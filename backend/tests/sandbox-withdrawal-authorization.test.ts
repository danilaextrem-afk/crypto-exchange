// Offline approval records are supplied only by this fixture. No runtime route or identity provider.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Decimal } from '../src/common/decimal.ts';
import { openDatabase } from '../src/db/database.ts';
import { SpotLedger } from '../src/exchange/spot-ledger.ts';
import type { SandboxWithdrawalApproval } from '../src/funding/processing.ts';
import { admitsSandboxWithdrawal, broadcastWithdrawal, requestWithdrawal } from '../src/funding/processing.ts';
import { SandboxChain } from '../src/funding/sandbox-chain.ts';

test('only a matching unused sandbox withdrawal approval can reserve funds and dispatch', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE fixture_approvals (
    operation TEXT PRIMARY KEY, wallet TEXT NOT NULL, asset TEXT NOT NULL, gross TEXT NOT NULL,
    address TEXT NOT NULL, decision TEXT NOT NULL, expires_at INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0
  ) STRICT`);
  const ledger = new SpotLedger(db);
  const chain = new SandboxChain();
  const D = Decimal.parse;
  const wallet = 'alice';
  const available = { accountId: wallet, bucket: 'AVAILABLE' } as const;
  const locked = { accountId: wallet, bucket: 'LOCKED' } as const;
  ledger.issueSandbox('fixture:alice', wallet, 'BTC', '1');
  const intent = { operation: 'withdraw-001', asset: 'BTC', gross: '0.250000000000000001', address: chain.newAddress('BTC', 'recipient') };
  const rules = { minAmount: D('0.001'), maxAmount: D('1'), dailyRemaining: D('1'), fee: D('0.0005') };
  const expiresAt = 5000;
  let now = expiresAt - 1;
  let broadcasts = 0;
  const sender = { broadcast: (...args: Parameters<SandboxChain['broadcast']>) => {
    broadcasts++;
    return chain.broadcast(...args);
  } };

  // The acting wallet comes from trusted test context, separate from the submitted intent.
  function dispatch(actor: string, input: Partial<typeof intent>) {
    const { operation, asset, gross, address } = input;
    const amount = Decimal.tryParse(gross);
    if (!operation || !asset || !address || !amount) return 'DENIED';
    const from = { accountId: actor, bucket: 'AVAILABLE' } as const;
    const held = db.transaction(() => {
      const permit = db.get<SandboxWithdrawalApproval>(
        'SELECT wallet, operation AS operationId, asset, gross, address, decision, expires_at AS expiresAtMs FROM fixture_approvals WHERE operation = ? AND used = 0',
        operation);
      const requested = { operationId: operation, asset, address, amount };
      if (!admitsSandboxWithdrawal(permit, actor, requested, now)) return null;
      const step = requestWithdrawal({ ...requested, freeBalance: D(ledger.balance(from, asset)) }, rules, chain);
      if (step.operation.status !== 'HELD') return null;
      ledger.postBatch('fixture:hold:' + operation, [{ asset, from, to: { accountId: actor, bucket: 'LOCKED' }, amount: amount.toString() }]);
      db.run('UPDATE fixture_approvals SET used = 1 WHERE operation = ?', operation);
      return step.operation;
    });
    return held ? broadcastWithdrawal(held, sender).operation.status : 'DENIED';
  }

  const denied = (actor: string, input: Partial<typeof intent>) => {
    assert.equal(dispatch(actor, input), 'DENIED');
    assert.equal(broadcasts, 0);
    assert.equal(ledger.balance(available, 'BTC'), '1');
    assert.equal(ledger.balance(locked, 'BTC'), '0');
    assert.equal(db.get('SELECT COUNT(*) AS n FROM exchange_spot_journal')?.n, 1);
  };
  denied(wallet, intent);
  db.run('INSERT INTO fixture_approvals(operation, wallet, asset, gross, address, decision, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    intent.operation, wallet, intent.asset, intent.gross, intent.address, 'DENY', expiresAt);
  denied(wallet, intent);
  db.run("UPDATE fixture_approvals SET decision = 'ALLOW' WHERE operation = ?", intent.operation);
  denied('bob', intent);
  for (const diff of [{ operation: 'withdraw-002' }, { asset: 'ETH' }, { address: chain.newAddress('BTC', 'other') },
    { gross: '0.250000000000000002' }, { gross: undefined }, { address: undefined }]) {
    denied(wallet, { ...intent, ...diff });
  }
  for (now of [expiresAt, expiresAt + 1, NaN, -1]) denied(wallet, intent);
  now = expiresAt - 1;
  assert.equal(dispatch(wallet, intent), 'BROADCAST');
  assert.equal(dispatch(wallet, intent), 'DENIED');
  assert.equal(broadcasts, 1);
  const proof = chain.getBroadcastAssociation(intent.operation)!;
  const transfer = chain.getTransfer(proof.txId)!;
  assert.deepEqual([transfer.asset, transfer.address, transfer.amount.toString()], ['BTC', intent.address, '0.249500000000000001']);
  assert.equal(ledger.balance(available, 'BTC'), '0.749999999999999999');
  assert.equal(ledger.balance(locked, 'BTC'), intent.gross);
  assert.deepEqual(ledger.reconcile(), []);
});
