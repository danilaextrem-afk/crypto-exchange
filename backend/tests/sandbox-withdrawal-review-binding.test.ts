import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Decimal } from '../src/common/decimal.ts';
import { advanceWithdrawal, applyEffects, broadcastWithdrawal, requestWithdrawal, reviewUnknownWithdrawal } from '../src/funding/processing.ts';
import { SandboxChain } from '../src/funding/sandbox-chain.ts';

const D = Decimal.parse;

function ambiguous(chain: SandboxChain, externalSideEffect: boolean) {
  const asset = 'BTC';
  const address = chain.newAddress(asset, 'synthetic');
  const held = requestWithdrawal({ operationId: 'offline-review', asset, address, amount: D('0.25000001'), freeBalance: D('1') },
    { minAmount: D('0.001'), maxAmount: D('1'), dailyRemaining: D('1'), fee: D('0.0005') }, chain);
  assert.equal(held.operation.status, 'HELD');
  let calls = 0;
  const sender = { broadcast: (...args: Parameters<SandboxChain['broadcast']>) => {
    calls++;
    if (externalSideEffect) chain.broadcast(...args);
    throw new Error('simulated acknowledgement loss');
  } };
  const unknown = broadcastWithdrawal(held.operation, sender);
  assert.equal(unknown.operation.status, 'BROADCAST_UNKNOWN');
  assert.equal(unknown.operation.txId, null);
  return { held, unknown, sender, sendCount: () => calls };
}

test('explicit review binds the sandbox operation association, but waits for normal finality', () => {
  const chain = new SandboxChain(2);
  const { held, unknown, sender, sendCount } = ambiguous(chain, true);
  const operation = unknown.operation;
  const association = chain.getBroadcastAssociation(operation.operationId);
  assert.ok(association);
  assert.equal(association.operationId, operation.operationId);

  chain.mine();
  const reviewed = reviewUnknownWithdrawal(operation, chain);
  assert.equal(reviewed.operation.status, 'BROADCAST');
  assert.equal(reviewed.operation.txId, association.txId);
  assert.deepEqual(reviewed.effects, []);
  assert.deepEqual(broadcastWithdrawal(reviewed.operation, sender).effects, []);
  assert.equal(sendCount(), 1);
  chain.mine();
  const observation = chain.getTransfer(association.txId);
  const settled = advanceWithdrawal(reviewed.operation, observation, chain);
  assert.equal(settled.operation.status, 'COMPLETED');
  assert.deepEqual(advanceWithdrawal(settled.operation, observation, chain).effects, []);
  assert.deepEqual(reviewUnknownWithdrawal(settled.operation, chain).effects, []);
  const balance = applyEffects({ free: D('1'), held: D('0') }, [...held.effects, ...unknown.effects, ...reviewed.effects, ...settled.effects]);
  assert.deepEqual([balance.free, balance.held, balance.paidOut, balance.fees].map(x => x.toString()),
    ['0.74999999', '0', '0.24950001', '0.0005']);
});

test('a different operation with the same address and amount cannot resolve an ambiguous withdrawal', () => {
  const chain = new SandboxChain(2);
  const { unknown, sender, sendCount } = ambiguous(chain, false);
  const op = unknown.operation;
  chain.broadcast('offline-other', op.asset, op.address, op.amount.sub(op.fee));
  chain.mine(2);
  const foreign = chain.getBroadcastAssociation('offline-other');
  assert.ok(foreign);
  const reviewers = [
    chain, // the exact operation association is missing, even though a matching transfer exists
    { sandbox: true, finality: chain.finality, getBroadcastAssociation: () => foreign, getTransfer: chain.getTransfer.bind(chain) },
    { sandbox: true, finality: chain.finality, getBroadcastAssociation: () => { throw new Error('unavailable'); }, getTransfer: chain.getTransfer.bind(chain) },
  ];
  for (const reviewer of reviewers) {
    const result = reviewUnknownWithdrawal(op, reviewer);
    assert.deepEqual(result.operation, op);
    assert.deepEqual(result.effects, []);
    assert.deepEqual(broadcastWithdrawal(result.operation, sender).effects, []);
  }
  assert.equal(sendCount(), 1);
});

test('conflicting transfer identity remains held, even with an exact operation association', () => {
  const chain = new SandboxChain(2);
  const { unknown } = ambiguous(chain, true);
  const op = unknown.operation;
  chain.mine(2);
  const proof = chain.getBroadcastAssociation(op.operationId);
  assert.ok(proof);
  const transfer = chain.getTransfer(proof.txId);
  assert.ok(transfer);
  for (const observation of [null, { ...transfer, txId: 'unbound' }, { ...transfer, address: 'another-address' },
      { ...transfer, asset: 'OTHER' }, { ...transfer, amount: D('0.25') }, { ...transfer, canonical: false },
      { ...transfer, confirmations: NaN }]) {
    const result = reviewUnknownWithdrawal(op, { sandbox: true, finality: chain.finality,
      getBroadcastAssociation: () => proof, getTransfer: () => observation });
    assert.deepEqual(result.operation, op);
    assert.deepEqual(result.effects, []);
  }
  const nonSandbox = reviewUnknownWithdrawal(op, { sandbox: false, finality: chain.finality,
    getBroadcastAssociation: () => { throw new Error('must never be called'); }, getTransfer: () => null });
  assert.deepEqual(nonSandbox.operation, op);
  assert.deepEqual(nonSandbox.effects, []);
  const reviewedAfterFinality = reviewUnknownWithdrawal(op, chain);
  assert.equal(reviewedAfterFinality.operation.status, 'COMPLETED');
  assert.deepEqual(reviewedAfterFinality.effects.map(x => x.kind), ['SETTLE']);
  assert.deepEqual(reviewUnknownWithdrawal(reviewedAfterFinality.operation, chain).effects, []);
});
