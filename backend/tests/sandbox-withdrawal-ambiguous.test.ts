import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Decimal } from '../src/common/decimal.ts';
import { advanceWithdrawal, applyEffects, broadcastWithdrawal, requestWithdrawal } from '../src/funding/processing.ts';
import type { WithdrawalOperation } from '../src/funding/processing.ts';
import { SandboxChain } from '../src/funding/sandbox-chain.ts';

const D = Decimal.parse;

function held(chain: SandboxChain) {
  const asset = 'BTC';
  const address = chain.newAddress(asset, 'synthetic');
  const step = requestWithdrawal({ operationId: 'offline-ack-loss', asset, address, amount: D('0.25000001'), freeBalance: D('1') },
    { minAmount: D('0.001'), maxAmount: D('1'), dailyRemaining: D('1'), fee: D('0.0005') }, chain);
  assert.equal(step.operation.status, 'HELD');
  return step;
}

test('sandbox transfer accepted before acknowledgement loss remains held with no retry or guessed settlement', () => {
  const chain = new SandboxChain(2);
  const start = held(chain);
  let txId = '';
  let sends = 0;
  const sender = { broadcast: (...args: Parameters<SandboxChain['broadcast']>) => {
    sends++;
    txId = chain.broadcast(...args).txId;
    throw new Error('synthetic acknowledgement lost');
  } };
  const unknown = broadcastWithdrawal(start.operation, sender);
  assert.equal(unknown.operation.status, 'BROADCAST_UNKNOWN');
  assert.equal(unknown.operation.txId, null);
  assert.deepEqual(unknown.effects, []);
  assert.match(unknown.note ?? '', /manual review/);

  // The persistence representation is deliberately the same serialized state format as the fixture in #59.
  const stored: Omit<WithdrawalOperation, 'amount' | 'fee'> & { amount: string; fee: string } =
    JSON.parse(JSON.stringify(unknown.operation));
  const recovered: WithdrawalOperation = { ...stored, amount: D(stored.amount), fee: D(stored.fee) };
  assert.deepEqual(broadcastWithdrawal(recovered, sender).effects, []);
  assert.equal(sends, 1, 'a persisted uncertain outcome never invokes the sender again');

  chain.mine(2);
  const observed = chain.getTransfer(txId);
  assert.ok(observed);
  assert.equal(observed.amount.toString(), '0.24950001');
  assert.equal(observed.confirmations, 2);
  const poll = advanceWithdrawal(recovered, observed, chain);
  assert.equal(poll.operation.status, 'BROADCAST_UNKNOWN');
  assert.deepEqual(poll.effects, [], 'an unbound confirmation must not settle');
  const { free, held: reserve, paidOut, fees } = applyEffects({ free: D('1'), held: D('0') },
    [...start.effects, ...unknown.effects, ...poll.effects]);
  assert.deepEqual([free, reserve, paidOut, fees].map(value => value.toString()), ['0.74999999', '0.25000001', '0', '0']);
});

test('missing transaction identity keeps the hold, but a proven rejection releases it', () => {
  const chain = new SandboxChain();
  const start = held(chain);
  const badAck = broadcastWithdrawal(start.operation, { broadcast: () => ({ txId: '' }) });
  assert.equal(badAck.operation.status, 'BROADCAST_UNKNOWN');
  assert.deepEqual(badAck.effects, []);
  chain.failNextBroadcast = true;
  const rejected = broadcastWithdrawal(start.operation, chain);
  assert.equal(rejected.operation.status, 'FAILED');
  assert.deepEqual(rejected.effects, [{ kind: 'RELEASE', asset: 'BTC', amount: D('0.25000001') }]);
});
