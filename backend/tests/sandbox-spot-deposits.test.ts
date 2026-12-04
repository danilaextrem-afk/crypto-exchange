import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { reconcile } from '../scripts/spot-reconcile-report.ts';
import { Decimal } from '../src/common/decimal.ts';
import { openDatabase } from '../src/db/database.ts';
import { SpotCommandQueue } from '../src/exchange/spot-command-queue.ts';
import { SpotLedger } from '../src/exchange/spot-ledger.ts';
import { SpotSettlement } from '../src/exchange/spot-settlement.ts';
import { SandboxChain } from '../src/funding/sandbox-chain.ts';
import { SandboxSpotDeposits } from '../src/funding/sandbox-spot-deposits.ts';
import { backupDatabase, verifyBackup } from '../src/ops/backup.ts';

const D = Decimal.parse;
const trader = { accountId: 'trader', bucket: 'AVAILABLE' } as const;

test('a confirmed deposit credits the Spot wallet once across reopen and backup restore, and can fund an order', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'spot-offline-deposits-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'spot.sqlite');
  const chain = new SandboxChain(2);
  const address = chain.newAddress('USDT', trader.accountId);
  const tx = chain.incoming('USDT', address, D('15'));
  const first = openDatabase(path);
  try {
    const deposits = new SandboxSpotDeposits(first, chain);
    deposits.bindAddress(address, trader.accountId, 'USDT', D('1'));
    chain.mine();
    assert.equal(deposits.observe(tx), 'CONFIRMING');
    assert.equal(new SpotLedger(first).balance(trader, 'USDT'), '0');
  } finally { first.close(); }

  const reopened = openDatabase(path);
  try {
    const deposits = new SandboxSpotDeposits(reopened, chain);
    const unavailable = new SandboxSpotDeposits(reopened, new SandboxChain(2));
    assert.equal(unavailable.observe(tx), 'CONFIRMING');
    assert.equal(unavailable.observe('unknown'), null);
    chain.mine();
    assert.equal(deposits.observe(tx), 'CREDITED');
    assert.equal(new SpotLedger(reopened).balance(trader, 'USDT'), '15');
    const symbol = 'BTCUSDT';
    const worker = new SpotSettlement(reopened, { symbol, base: 'BTC', quote: 'USDT', tickSize: '0.01', quantityStep: '0.01', minNotional: '1' });
    const order = new SpotCommandQueue(reopened).enqueue(trader.accountId, 'buy-from-deposit',
      { kind: 'place', symbol, side: 'BUY', quantity: '1', limitPrice: '10', tif: 'GTC' });
    assert.equal(worker.processNext(), order.sequence);
    assert.deepEqual(worker.snapshot().bids, [{ price: '10', quantity: '1' }]);
  } finally { reopened.close(); }

  const backup = await backupDatabase(path, join(dir, 'backups'));
  assert.equal(verifyBackup(backup.file, { requireSpot: true }).integrity, 'ok');
  assert.equal(reconcile(backup.file).ok, true);
  const copy = join(dir, 'restored.sqlite');
  copyFileSync(backup.file, copy);
  const restored = openDatabase(copy);
  try {
    const deposits = new SandboxSpotDeposits(restored, chain);
    assert.equal(deposits.observe(tx), 'CREDITED');
    const ledger = new SpotLedger(restored);
    assert.equal(ledger.balance(trader, 'USDT'), '5');
    assert.deepEqual(ledger.reconcile(), []);
    restored.run('DELETE FROM exchange_spot_deposits WHERE tx_id = ?', tx);
    restored.exec('PRAGMA journal_mode = DELETE');
  } finally { restored.close(); }
  const damaged = reconcile(copy);
  assert.equal(damaged.ok, false);
  assert.equal(damaged.invariantViolations.spot_journal_vs_balance, 0);
  assert.equal(damaged.invariantViolations.spot_deposits_vs_journal, 1);
});

test('only registered inbound transfers can be credited and confirmed credits survive a reorg in review', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const chain = new SandboxChain(2);
  const deposits = new SandboxSpotDeposits(db, chain);
  const address = chain.newAddress('USDT', trader.accountId);
  deposits.bindAddress(address, trader.accountId, 'USDT', D('1'));
  deposits.bindAddress(address, trader.accountId, 'USDT', D('1.0'));
  assert.throws(() => deposits.bindAddress(address, 'other-wallet', 'USDT', D('1')), /binding conflict/);
  const valid = chain.incoming('USDT', address, D('2.5'));
  const dropped = chain.incoming('USDT', address, D('3'));
  const dust = chain.incoming('USDT', address, D('0.5'));
  const wrongAsset = chain.incoming('BTC', address, D('2'));
  const unbound = chain.incoming('USDT', chain.newAddress('USDT', 'other'), D('5'));
  const outbound = chain.broadcast('payout', 'USDT', address, D('4')).txId;
  assert.equal(deposits.observe(dropped), 'CONFIRMING');
  chain.reorgOut(dropped);
  assert.equal(deposits.observe(dropped), 'DROPPED');
  chain.mine(2);
  for (const tx of [dust, wrongAsset, unbound, outbound]) assert.equal(deposits.observe(tx), null);
  assert.equal(deposits.observe(valid), 'CREDITED');
  chain.reorgOut(valid);
  assert.equal(deposits.observe(valid), 'REVIEW');
  assert.equal(deposits.observe(valid), 'REVIEW');
  assert.equal(new SpotLedger(db).balance(trader, 'USDT'), '2.5');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM exchange_spot_journal')?.n, 1);
});

test('deposit state write failure rolls back issuance and a retry issues exactly one posting', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const chain = new SandboxChain(1);
  const deposits = new SandboxSpotDeposits(db, chain);
  const address = chain.newAddress('USDT', trader.accountId);
  deposits.bindAddress(address, trader.accountId, 'USDT', D('1'));
  const tx = chain.incoming('USDT', address, D('5'));
  assert.equal(deposits.observe(tx), 'CONFIRMING');
  chain.mine();
  db.exec(`CREATE TRIGGER reject_state BEFORE UPDATE ON exchange_spot_deposits
    BEGIN SELECT RAISE(ABORT, 'fixture state write failed'); END`);
  const ledger = new SpotLedger(db);
  assert.throws(() => deposits.observe(tx), /fixture state write failed/);
  assert.equal(ledger.balance(trader, 'USDT'), '0');
  assert.equal(db.get('SELECT status FROM exchange_spot_deposits WHERE tx_id = ?', tx)?.status, 'CONFIRMING');
  db.exec('DROP TRIGGER reject_state');
  assert.equal(deposits.observe(tx), 'CREDITED');
  assert.equal(deposits.observe(tx), 'CREDITED');
  assert.equal(ledger.balance(trader, 'USDT'), '5');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM exchange_spot_journal')?.n, 1);
});

test('non-sandbox sources are rejected before any observation', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const getIncoming = () => { throw new Error('inbound source must not be called'); };
  for (const source of [{ sandbox: false, network: 'sandbox' }, { sandbox: true, network: 'mainnet' }]) {
    assert.throws(() => new SandboxSpotDeposits(db, { ...source, finality: 2, isValidAddress: () => true, getIncoming }),
      /require an offline sandbox source/);
  }
});

test('credited deposit losing finality remains credited exactly once but is durably flagged for review', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const chain = new SandboxChain(3);
  const address = chain.newAddress('USDT', trader.accountId);
  const txId = chain.incoming('USDT', address, D('5'));
  let confirmations = 3;
  const deposits = new SandboxSpotDeposits(db, {
    sandbox: true, network: 'sandbox', finality: 3,
    isValidAddress: address => chain.isValidAddress(address),
    getIncoming: id => {
      const evidence = chain.getIncoming(id);
      return evidence === null ? null : { ...evidence, confirmations };
    },
  });
  deposits.bindAddress(address, trader.accountId, 'USDT', D('1'));
  assert.equal(deposits.observe(txId), 'CREDITED');
  // The same transaction remains canonical after re-inclusion, but is now only one block deep.
  confirmations = 1;
  assert.equal(deposits.observe(txId), 'REVIEW');
  assert.deepEqual({ ...db.get('SELECT status, confirmations, credited FROM exchange_spot_deposits WHERE tx_id = ?', txId) },
    { status: 'REVIEW', confirmations: 1, credited: 1 });
  confirmations = 6;
  assert.equal(deposits.observe(txId), 'REVIEW');
  const ledger = new SpotLedger(db);
  assert.equal(ledger.balance(trader, 'USDT'), '5');
  assert.deepEqual(ledger.reconcile(), []);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM exchange_spot_journal')?.n, 1);
});
