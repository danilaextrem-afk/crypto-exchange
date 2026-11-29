import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDatabase } from '../src/db/database.ts';
import { SpotCommandQueue } from '../src/exchange/spot-command-queue.ts';
import { SpotInsufficientFunds, SpotLedger } from '../src/exchange/spot-ledger.ts';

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
