// Offline evidence for #52. Only this test opens these synthetic tables.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Decimal } from '../src/common/decimal.ts';
import { Database } from '../src/db/database.ts';
import type { ChainTransfer } from '../src/funding/chain-adapter.ts';
import { advanceDeposit, applyEffects, broadcastWithdrawal, detectDeposit, requestWithdrawal } from '../src/funding/processing.ts';
import type { DepositOperation, LedgerEffect } from '../src/funding/processing.ts';
import { SandboxChain } from '../src/funding/sandbox-chain.ts';

const D = Decimal.parse;
type DepositRow = Omit<DepositOperation, 'amount'> & { amount: string };

class FundingFixture {
  readonly db: Database;
  constructor(path: string) {
    this.db = new Database(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS deposits (
        operationId TEXT PRIMARY KEY, txId TEXT NOT NULL UNIQUE, address TEXT NOT NULL, asset TEXT NOT NULL,
        amount TEXT NOT NULL, status TEXT NOT NULL, confirmations INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS effects (
        operationId TEXT NOT NULL, kind TEXT NOT NULL, amount TEXT NOT NULL, asset TEXT NOT NULL,
        PRIMARY KEY(operationId, kind)
      ) STRICT;
    `);
  }

  deposit(id: string): DepositOperation {
    const row = this.db.get<DepositRow>('SELECT * FROM deposits WHERE operationId = ?', id);
    assert.ok(row);
    return { ...row, amount: D(row.amount) };
  }

  record(id: string, effects: readonly LedgerEffect[]) {
    for (const effect of effects) {
      assert.ok(effect.kind !== 'SETTLE', 'this fixture exercises the release path');
      this.db.run('INSERT INTO effects VALUES (?, ?, ?, ?)', id, effect.kind, effect.amount.toString(), effect.asset);
    }
  }

  observe(id: string, transfer: ChainTransfer, chain: SandboxChain) {
    return this.db.transaction(() => {
      if (!this.db.get('SELECT 1 FROM deposits WHERE operationId = ?', id)) {
        const first = detectDeposit(id, transfer, { minAmount: D('0.0001') });
        assert.ok(first);
        const op = first.operation;
        this.db.run('INSERT INTO deposits VALUES (?, ?, ?, ?, ?, ?, ?)',
          id, op.txId, op.address, op.asset, op.amount.toString(), op.status, op.confirmations);
      }
      const step = advanceDeposit(this.deposit(id), transfer, chain);
      this.record(id, step.effects);
      this.db.run('UPDATE deposits SET status = ?, confirmations = ? WHERE operationId = ?',
        step.operation.status, step.operation.confirmations, id);
      return step;
    });
  }

  balances(asset: string) {
    const rows = this.db.all<{ kind: 'CREDIT' | 'HOLD' | 'RELEASE'; amount: string }>(
      'SELECT kind, amount FROM effects WHERE asset = ? ORDER BY rowid', asset);
    return applyEffects({ free: D('0'), held: D('0') }, rows.map(row => ({ ...row, asset, amount: D(row.amount) })));
  }
}

test('offline deposit replay after reopen preserves identity and reconciles a failed withdrawal', () => {
  const dir = mkdtempSync(join(tmpdir(), 'veltrix-funding-replay-'));
  const path = join(dir, 'synthetic.sqlite');
  let fixture = new FundingFixture(path);
  try {
    const chain = new SandboxChain(2);
    const id = 'deposit-replay';
    const asset = 'BTC';
    const amount = D('0.25000001');
    const address = chain.newAddress(asset, id);
    const txId = chain.incoming(asset, address, amount);
    chain.mine();
    assert.equal(fixture.observe(id, chain.getTransfer(txId)!, chain).operation.status, 'CONFIRMING');
    assert.equal(fixture.balances(asset).free.toString(), '0');
    chain.mine();
    const event = chain.getTransfer(txId)!;
    assert.equal(fixture.observe(id, event, chain).operation.status, 'CREDITED');
    fixture.db.close();
    fixture = new FundingFixture(path);
    assert.deepEqual(fixture.deposit(id), { operationId: id, txId, asset, address, amount, status: 'CREDITED', confirmations: 2 });
    assert.deepEqual(fixture.observe(id, event, chain).effects, []);
    const check = (free: string, held: string) => {
      const balance = fixture.balances(asset);
      assert.deepEqual([balance.free, balance.held, balance.paidOut, balance.fees].map(v => v.toString()), [free, held, '0', '0']);
      assert.equal(balance.free.add(balance.held).toString(), event.amount.toString());
    };
    check('0.25000001', '0');
    const withdrawalId = 'withdraw-replay';
    const reserved = requestWithdrawal({ operationId: withdrawalId, asset, address: chain.newAddress(asset, withdrawalId),
      amount: D('0.10000001'), freeBalance: fixture.balances(asset).free },
    { minAmount: D('0.001'), maxAmount: D('1'), dailyRemaining: D('1'), fee: D('0.0005') }, chain);
    assert.equal(reserved.operation.status, 'HELD');
    fixture.record(withdrawalId, reserved.effects);
    check('0.15', '0.10000001');
    chain.failNextBroadcast = true;
    const failed = broadcastWithdrawal(reserved.operation, chain);
    assert.equal(failed.operation.status, 'FAILED');
    fixture.record(withdrawalId, failed.effects);
    assert.deepEqual(broadcastWithdrawal(failed.operation, chain).effects, []);
    check('0.25000001', '0');
    assert.deepEqual(fixture.db.all<{ kind: string }>('SELECT kind FROM effects ORDER BY rowid').map(r => r.kind),
      ['CREDIT', 'HOLD', 'RELEASE']);
    const changed = fixture.observe(id, { ...event, address: chain.newAddress(asset, 'different') }, chain);
    assert.equal(changed.operation.status, 'REVIEW');
    assert.deepEqual(changed.effects, []);
    assert.equal(fixture.deposit(id).address, address);
    check('0.25000001', '0');
  } finally {
    fixture.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
