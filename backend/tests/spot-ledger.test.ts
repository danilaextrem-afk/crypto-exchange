import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDatabase } from '../src/db/database.ts';
import { SpotCommandQueue } from '../src/exchange/spot-command-queue.ts';
import { SpotInsufficientFunds, SpotLedger } from '../src/exchange/spot-ledger.ts';
import { checkIntegrity } from '../src/ops/integrity.ts';

const available = { accountId: 'alice', bucket: 'AVAILABLE' } as const;
const locked = { accountId: 'alice', bucket: 'LOCKED' } as const;
const reservation = { asset: 'USDT', from: available, to: locked, amount: '0.100000000000000000000001' } as const;

test('spot ledger reserves exact amounts and replays normalized postings once', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const ledger = new SpotLedger(db);
  ledger.issueSandbox('seed', 'alice', 'USDT', '2.0');
  ledger.issueSandbox('seed', 'alice', 'USDT', '2');
  ledger.postBatch('reserve', [reservation]);
  ledger.postBatch('reserve', [reservation]);
  assert.throws(() => ledger.postBatch('reserve', [{ ...reservation, amount: '1' }]), /reference conflict/);
  assert.equal(ledger.balance(available, 'USDT'), '1.899999999999999999999999');
  assert.equal(ledger.balance(locked, 'USDT'), reservation.amount);
  assert.deepEqual(ledger.reconcile(), []);
  assert.throws(() => db.exec('UPDATE exchange_spot_journal SET amount = amount'), /append-only/);
  assert.throws(() => db.exec('DELETE FROM exchange_spot_journal'), /append-only/);
  assert.throws(() => db.exec('INSERT OR REPLACE INTO exchange_spot_journal SELECT * FROM exchange_spot_journal'), /append-only/);
});

test('spot queue, balance projections, journal and outbox commit together', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const ledger = new SpotLedger(db);
  const queue = new SpotCommandQueue(db);
  const command = { kind: 'place', symbol: 'BTCUSDT', side: 'BUY', limitPrice: '1', quantity: '1', tif: 'GTC' } as const;
  ledger.issueSandbox('seed', 'alice', 'USDT', '1');
  queue.enqueue('alice', 'one', command);
  assert.throws(() => queue.processNext(command.symbol, (_, __, sequence) => {
    ledger.postBatch(`command:${sequence}`, [reservation, { ...reservation, amount: '1' }]);
    return { result: 'reserved', events: ['reserved'] };
  }), SpotInsufficientFunds);
  assert.equal(ledger.balance(locked, 'USDT'), '0');
  assert.deepEqual(queue.readEvents(command.symbol, '0'), []);
  assert.equal(queue.enqueue('alice', 'one', command).state, 'PENDING');
  queue.processNext(command.symbol, (_, __, sequence) => {
    ledger.postBatch(`command:${sequence}`, [reservation]);
    return { result: 'reserved', events: ['reserved'] };
  });
  assert.equal(ledger.balance(locked, 'USDT'), reservation.amount);
  assert.equal(queue.enqueue('alice', 'one', command).result, 'reserved');
  assert.deepEqual(queue.readEvents(command.symbol, '0'), [{ sequence: '1', payload: 'reserved' }]);
  assert.deepEqual(ledger.reconcile(), []);
});

test('spot reconciliation identifies projection drift and funding stays isolated', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const ledger = new SpotLedger(db);
  assert.throws(() => ledger.issueSandbox('forged', '@sandbox', 'USDT', '1'), RangeError);
  ledger.issueSandbox('seed', 'alice', 'USDT', '3');
  db.run('UPDATE exchange_spot_balances SET amount = ? WHERE account_id = ?', '2', 'alice');
  assert.deepEqual(ledger.reconcile(), [{ accountId: 'alice', asset: 'USDT', bucket: 'AVAILABLE', expected: '3', actual: '2' }]);
  assert.deepEqual(db.all('SELECT * FROM demo_balances'), []);
});


test('integrity rejects nonpositive journal amounts even when the balance projection agrees', () => {
  for (const amount of ['0', '-1']) {
    const db = openDatabase(':memory:');
    try {
      db.run('INSERT INTO exchange_spot_journal VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        'damaged-credit', 0, 'USDT', '@sandbox', 'ISSUANCE', 'alice', 'AVAILABLE', amount);
      db.run('INSERT INTO exchange_spot_balances VALUES (?, ?, ?, ?)',
        '@sandbox', 'USDT', 'ISSUANCE', amount === '0' ? '0' : '1');
      db.run('INSERT INTO exchange_spot_balances VALUES (?, ?, ?, ?)',
        'alice', 'USDT', 'AVAILABLE', amount);
      assert.equal(db.get<{ integrity_check: string }>('PRAGMA integrity_check')?.integrity_check, 'ok');
      const report = checkIntegrity(db, Date.now, true);
      assert.equal(report.ok, false, amount);
      assert.ok(report.violations.some((v) => v.check === 'spot_invalid_amount'));
    } finally { db.close(); }
  }
});

test('integrity rejects a balanced journal with an overdrawn customer while allowing negative issuance', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const ledger = new SpotLedger(db);
  ledger.issueSandbox('seed', 'alice', 'USDT', '1');
  assert.equal(checkIntegrity(db, Date.now, true).ok, true);
  db.run('INSERT INTO exchange_spot_journal VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    'damaged-transfer', 0, 'USDT', 'alice', 'AVAILABLE', 'bob', 'AVAILABLE', '2');
  db.run('UPDATE exchange_spot_balances SET amount = ? WHERE account_id = ?', '-1', 'alice');
  db.run('INSERT INTO exchange_spot_balances VALUES (?, ?, ?, ?)', 'bob', 'USDT', 'AVAILABLE', '2');
  const report = checkIntegrity(db, Date.now, true);
  assert.equal(report.ok, false);
  assert.ok(report.violations.some((v) => v.check === 'spot_invalid_amount'));
});
