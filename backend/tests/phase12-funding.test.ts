/**
 * Phase 12, wallet layer — SANDBOX rules only. The processing state machines run against an in-memory
 * chain imitation; nothing here touches user balances, the HTTP API or a network.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { advanceDeposit, advanceWithdrawal, applyEffects, broadcastWithdrawal, detectDeposit, requestWithdrawal, reviewUnknownWithdrawal } from '../src/funding/processing.ts';
import type { DepositOperation, LedgerEffect, WithdrawalOperation } from '../src/funding/processing.ts';
import { SandboxChain } from '../src/funding/sandbox-chain.ts';
import { D } from './helpers.ts';

const depositRules = { minAmount: D('0.0001') };
const withdrawalRules = { minAmount: D('0.001'), maxAmount: D('5'), dailyRemaining: D('2'), fee: D('0.0005') };

describe('Phase 12 funding sandbox: deposits', () => {
  it('is credited once, only at finality — not a block earlier, not twice', () => {
    const chain = new SandboxChain(3);
    const address = chain.newAddress('BTC', 'op-dep-0001');
    assert.equal(chain.newAddress('BTC', 'op-dep-0001'), address, 'one address per operation');
    const txId = chain.incoming('BTC', address, D('0.25'));
    const first = detectDeposit('op-dep-0001', chain.getTransfer(txId)!, depositRules);
    assert.ok(first !== null);
    let op: DepositOperation = first.operation;
    const effects: LedgerEffect[] = [];
    const look = () => {
      const step = advanceDeposit(op, chain.getTransfer(txId), chain);
      op = step.operation;
      effects.push(...step.effects);
      return step;
    };
    look();
    assert.deepEqual([op.status, op.confirmations, effects.length], ['CONFIRMING', 0, 0]);
    chain.mine(2);
    look();
    assert.deepEqual([op.status, op.confirmations, effects.length], ['CONFIRMING', 2, 0], 'two of three confirmations: nothing yet');
    chain.mine(1);
    look();
    assert.deepEqual([op.status, effects.map((e) => `${e.kind} ${e.amount}`)], ['CREDITED', ['CREDIT 0.25']]);
    chain.mine(10);
    for (let i = 0; i < 5; i++) look();
    assert.equal(effects.length, 1, 'looking again never credits again');
    assert.equal(applyEffects({ free: D('0'), held: D('0') }, effects).free.toString(), '0.25');
  });

  it('a transfer dropped before finality is never credited; one that vanishes after the credit goes to a person', () => {
    const chain = new SandboxChain(3);
    const txA = chain.incoming('BTC', chain.newAddress('BTC', 'a'), D('1'));
    let a = detectDeposit('op-a-000001', chain.getTransfer(txA)!, depositRules)!.operation;
    chain.mine(2);
    a = advanceDeposit(a, chain.getTransfer(txA), chain).operation;
    chain.reorgOut(txA);
    const dropped = advanceDeposit(a, chain.getTransfer(txA), chain);
    assert.deepEqual([dropped.operation.status, dropped.effects.length], ['DROPPED', 0]);
    chain.mine(10);
    assert.deepEqual(advanceDeposit(dropped.operation, chain.getTransfer(txA), chain).effects, [], 'a dropped deposit stays dropped');

    const txB = chain.incoming('BTC', chain.newAddress('BTC', 'b'), D('1'));
    let b = detectDeposit('op-b-000001', chain.getTransfer(txB)!, depositRules)!.operation;
    chain.mine(3);
    b = advanceDeposit(b, chain.getTransfer(txB), chain).operation;
    assert.equal(b.status, 'CREDITED');
    chain.reorgOut(txB);
    const review = advanceDeposit(b, chain.getTransfer(txB), chain);
    assert.deepEqual([review.operation.status, review.effects.length], ['REVIEW', 0], 'no automatic reversal');
    assert.match(review.note ?? '', /manual review/);
  });

  it('only credits observations for the recorded transfer and deposit address', () => {
    const chain = new SandboxChain(2);
    const address = chain.newAddress('BTC', 'deposit-identity-check');
    const txId = chain.incoming('BTC', address, D('1'));
    const detected = detectDeposit('deposit-identity-check', chain.getTransfer(txId)!, depositRules)!.operation;
    chain.mine(2);
    const confirmed = chain.getTransfer(txId)!;
    for (const difference of [
      { txId: 'other-transaction' },
      { address: chain.newAddress('BTC', 'another-deposit') },
      { asset: 'ETH' },
    ]) {
      const result = advanceDeposit(detected, { ...confirmed, ...difference }, chain);
      assert.equal(result.operation.status, 'REVIEW');
      assert.deepEqual(result.effects, []);
    }
    for (const confirmations of [NaN, Infinity, -1, 2.5]) {
      assert.deepEqual(advanceDeposit(detected, { ...confirmed, confirmations }, chain).effects, []);
    }
    assert.deepEqual(advanceDeposit(detected, confirmed, { finality: 0 }).effects, []);
    assert.deepEqual(advanceDeposit(detected, confirmed, chain).effects.map((e) => e.kind), ['CREDIT']);
  });

  it('ignores dust and transfers the chain no longer describes the same way', () => {
    const chain = new SandboxChain(1);
    const dust = chain.incoming('BTC', chain.newAddress('BTC', 'd'), D('0.00001'));
    assert.equal(detectDeposit('op-d-000001', chain.getTransfer(dust)!, depositRules), null);
    const tx = chain.incoming('BTC', chain.newAddress('BTC', 'e'), D('1'));
    const op = detectDeposit('op-e-000001', chain.getTransfer(tx)!, depositRules)!.operation;
    chain.mine(1);
    const changed = { ...chain.getTransfer(tx)!, amount: D('100') };
    assert.deepEqual([advanceDeposit(op, changed, chain).operation.status, advanceDeposit(op, changed, chain).effects.length], ['REVIEW', 0]);
  });
});

describe('Phase 12 funding sandbox: withdrawals', () => {
  const request = (over: Partial<Parameters<typeof requestWithdrawal>[0]> = {}) => ({ operationId: 'op-wd-000001', asset: 'BTC', address: 'sbx1btc000042', amount: D('0.5'), freeBalance: D('1'), ...over });

  it('holds first, pays once, settles at finality; free + held + paid + fee is the same at every step', () => {
    const chain = new SandboxChain(2);
    const effects: LedgerEffect[] = [];
    const held = requestWithdrawal(request(), withdrawalRules, chain);
    effects.push(...held.effects);
    assert.deepEqual([held.operation.status, effects.map((e) => `${e.kind} ${e.amount}`)], ['HELD', ['HOLD 0.5']]);
    let op: WithdrawalOperation = held.operation;
    const sent = broadcastWithdrawal(op, chain);
    op = sent.operation;
    assert.equal(op.status, 'BROADCAST');
    // A retry (a timeout, a restart) does not pay again: the chain got exactly one transaction.
    assert.equal(broadcastWithdrawal(op, chain).note, 'already sent');
    assert.equal(chain.broadcast(op.operationId, 'BTC', op.address, D('0.4995')).txId, op.txId);
    assert.equal(chain.getTransfer(op.txId!)?.amount.toString(), '0.4995', 'the amount minus the fee leaves');
    chain.mine(1);
    assert.equal(advanceWithdrawal(op, chain.getTransfer(op.txId!), chain).operation.status, 'BROADCAST');
    chain.mine(1);
    const done = advanceWithdrawal(op, chain.getTransfer(op.txId!), chain);
    effects.push(...done.effects);
    assert.equal(done.operation.status, 'COMPLETED');
    assert.deepEqual(advanceWithdrawal(done.operation, chain.getTransfer(op.txId!), chain).effects, [], 'settled once');
    const end = applyEffects({ free: D('1'), held: D('0') }, effects);
    assert.deepEqual([end.free.toString(), end.held.toString(), end.paidOut.toString(), end.fees.toString()], ['0.5', '0', '0.4995', '0.0005']);
    assert.equal(end.free.add(end.held).add(end.paidOut).add(end.fees).toString(), '1', 'nothing created, nothing lost');
  });

  it('keeps the hold unless a confirmed withdrawal matches the sent transfer', () => {
    const chain = new SandboxChain(2);
    const held = requestWithdrawal(request(), withdrawalRules, chain).operation;
    const sent = broadcastWithdrawal(held, chain).operation;
    chain.mine(2);
    const confirmed = chain.getTransfer(sent.txId!)!;
    for (const difference of [
      { txId: 'other-transaction' },
      { asset: 'ETH' },
      { address: chain.newAddress('BTC', 'another-recipient') },
      { amount: held.amount },
      { confirmations: NaN },
      { confirmations: 2.5 },
    ]) {
      const result = advanceWithdrawal(sent, { ...confirmed, ...difference }, chain);
      assert.deepEqual(result.operation, sent);
      assert.deepEqual(result.effects, []);
      assert.match(result.note ?? '', /funds remain held/);
    }
    assert.deepEqual(advanceWithdrawal(sent, confirmed, { finality: Infinity }).effects, []);
    assert.deepEqual(advanceWithdrawal(sent, confirmed, chain).effects.map((e) => e.kind), ['SETTLE']);
  });

  it('a failed broadcast releases the hold in full', () => {
    const chain = new SandboxChain(2);
    const held = requestWithdrawal(request(), withdrawalRules, chain);
    chain.failNextBroadcast = true;
    const failed = broadcastWithdrawal(held.operation, chain);
    assert.deepEqual([failed.operation.status, failed.effects.map((e) => `${e.kind} ${e.amount}`)], ['FAILED', ['RELEASE 0.5']]);
    const end = applyEffects({ free: D('1'), held: D('0') }, [...held.effects, ...failed.effects]);
    assert.deepEqual([end.free.toString(), end.held.toString()], ['1', '0']);
    assert.deepEqual(broadcastWithdrawal(failed.operation, chain).effects, [], 'a failed operation is not sent later by itself');
  });

  it('refuses misconfigured withdrawal policy without reserving any funds', () => {
    const chain = new SandboxChain(2);
    const invalidPolicies = [
      { ...withdrawalRules, fee: D('-0.1') },
      { ...withdrawalRules, minAmount: D('-1') },
      { ...withdrawalRules, maxAmount: D('0') },
      { ...withdrawalRules, minAmount: D('3'), maxAmount: D('2') },
      { ...withdrawalRules, dailyRemaining: D('-1') },
    ];
    for (const policy of invalidPolicies) {
      const result = requestWithdrawal(request(), policy, chain);
      assert.equal(result.operation.status, 'REJECTED');
      assert.deepEqual(result.effects, []);
      assert.match(result.note ?? '', /invalid withdrawal policy/);
    }
    const zeroFee = requestWithdrawal(request(), { ...withdrawalRules, fee: D('0') }, chain);
    assert.equal(zeroFee.operation.status, 'HELD');
  });

  it('keeps a corrupted stored withdrawal on hold at every stage, with no external calls or settlement', () => {
    const chain = new SandboxChain(2);
    const held = requestWithdrawal(request(), withdrawalRules, chain).operation;
    for (const invalid of [
      { ...held, fee: D('-0.1') },
      { ...held, fee: held.amount },
      { ...held, amount: D('0') },
    ]) {
      let calls = 0;
      const attempted = broadcastWithdrawal(invalid, { broadcast: () => { calls++; return { txId: 'unexpected' }; } });
      assert.deepEqual(attempted.operation, invalid);
      assert.deepEqual(attempted.effects, []);
      assert.equal(calls, 0);
      assert.match(attempted.note ?? '', /funds remain held/);
      const sent = { ...invalid, status: 'BROADCAST' as const, txId: 'synthetic-tx' };
      const transfer = {
        txId: sent.txId, asset: sent.asset, address: sent.address, amount: sent.amount.sub(sent.fee),
        confirmations: 2, canonical: true,
      };
      const advanced = advanceWithdrawal(sent, transfer, chain);
      assert.deepEqual(advanced.operation, sent);
      assert.deepEqual(advanced.effects, []);
      assert.match(advanced.note ?? '', /funds remain held/);
      const unknown = { ...invalid, status: 'BROADCAST_UNKNOWN' as const };
      const reviewed = reviewUnknownWithdrawal(unknown, {
        sandbox: true, finality: 2,
        getBroadcastAssociation: () => { calls++; return { operationId: unknown.operationId, txId: transfer.txId }; },
        getTransfer: () => { calls++; return transfer; },
      });
      assert.deepEqual(reviewed.operation, unknown);
      assert.deepEqual(reviewed.effects, []);
      assert.equal(calls, 0);
    }
  });

  it('refuses before holding anything: bad address, limits, fee, balance', () => {
    const chain = new SandboxChain(2);
    const cases: Array<[Partial<Parameters<typeof requestWithdrawal>[0]>, RegExp]> = [
      [{ address: '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa' }, /address is not valid/],
      [{ amount: D('0') }, /must be positive/],
      [{ amount: D('-1') }, /must be positive/],
      [{ amount: D('0.0005') }, /below the minimum/],
      [{ amount: D('6'), freeBalance: D('10') }, /above the limit/],
      [{ amount: D('3'), freeBalance: D('10') }, /daily limit/],
      [{ amount: D('1.5'), freeBalance: D('1') }, /not enough free funds/],
      [{ operationId: 'x' }, /invalid operation id/],
    ];
    for (const [over, reason] of cases) {
      const step = requestWithdrawal(request(over), withdrawalRules, chain);
      assert.deepEqual([step.operation.status, step.effects.length], ['REJECTED', 0], String(reason));
      assert.match(step.note ?? '', reason);
    }
    const feeOnly = requestWithdrawal(request({ amount: D('0.001') }), { ...withdrawalRules, fee: D('0.001') }, chain);
    assert.match(feeOnly.note ?? '', /does not cover the fee/);
  });
});

describe('Phase 12 funding: sandbox only, not connected', () => {
  const dir = new URL('../src/funding/', import.meta.url);
  const sources = readdirSync(dir).filter((f) => f.endsWith('.ts')).map((f) => [f, readFileSync(new URL(f, dir), 'utf8')] as const);

  it('the wallet layer has no network, no keys and no real-network adapter', () => {
    assert.deepEqual(sources.map(([f]) => f).sort(), [
      'chain-adapter.ts', 'custody-reconciliation.ts', 'processing.ts', 'sandbox-chain.ts', 'sandbox-spot-deposits.ts',
      'sandbox-spot-withdrawal-dispatch.ts', 'sandbox-spot-withdrawals.ts', 'sandbox-withdrawal-simulator.ts', 'synthetic-custody-network.ts',
    ]);
    for (const [file, text] of sources) {
      // The simulator namespaces synthetic IDs across restarts without generating any keys.
      const code = ['sandbox-chain.ts', 'sandbox-withdrawal-simulator.ts'].includes(file)
        ? text.replace("import { randomBytes } from 'node:crypto';", '') : text;
      assert.doesNotMatch(code, /from 'node:(http|https|net|tls|dgram|child_process|crypto)'|\bfetch\(|WebSocket|OutboundHttp/, `${file}: network or key code`);
      assert.doesNotMatch(text, /https?:\/\/|wss?:\/\/|privateKey|mnemonic|seed phrase|xprv|ethers|web3|bitcoinjs/i, `${file}: endpoint, key material or chain library`);
    }
    const implementations = sources.filter(([, text]) => /implements ChainAdapter/.test(text)).map(([f]) => f);
    assert.deepEqual(implementations, ['sandbox-chain.ts'], 'the only chain adapter is the in-memory imitation');
    assert.equal(new SandboxChain().sandbox, true);
  });

  it('the application exposes no funding service or route', () => {
    const walk = (url: URL): string[] => readdirSync(url, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === 'funding' ? [] : walk(new URL(`${e.name}/`, url))) : e.name.endsWith('.ts') ? [new URL(e.name, url).pathname] : []));
    const users = walk(new URL('../src/', import.meta.url)).filter((path) => /funding\//.test(readFileSync(path, 'utf8')));
    assert.deepEqual(users, []);
    assert.doesNotMatch(readFileSync(new URL('../docs/API.md', import.meta.url), 'utf8'), /\/v1\/(wallet|deposit|funding)/i);
  });
});
