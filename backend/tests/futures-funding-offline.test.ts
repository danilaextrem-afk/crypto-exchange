import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDatabase } from '../src/db/database.ts';
import type { Database } from '../src/db/database.ts';
import { SandboxFuturesFunding } from '../src/exchange/futures-funding.ts';
import { SandboxFuturesReductions } from '../src/exchange/futures-reduction.ts';
import { SandboxFuturesSettlement } from '../src/exchange/futures-settlement.ts';

const instrument = {
  symbol: 'BTCUSDT-PERP', tickSize: '0.01', lotSize: '0.01',
  minPrice: '1', maxPrice: '100', leverage: 5, feePercent: '0', quoteScale: 2,
};

function openLot(db: Database, worker: SandboxFuturesSettlement, buyer: string, seller: string, key: string, price: string, quantity: string) {
  worker.enqueue(seller, `${key}:sell`, { kind: 'place', side: 'SELL', limitPrice: price, quantity });
  worker.processNext();
  const { sequence } = worker.enqueue(buyer, `${key}:buy`, { kind: 'place', side: 'BUY', limitPrice: price, quantity });
  assert.equal(worker.processNext(), sequence);
  return db.get<{ id: string }>('SELECT CAST(id AS TEXT) AS id FROM exchange_futures_fills WHERE taker_seq = ?', sequence)!.id;
}

function closeLot(close: SandboxFuturesReductions, buyer: string, seller: string, fillId: string, quantity: string, closePrice: string) {
  const terms = { fillId, quantity, closePrice };
  assert.equal(close.propose(buyer, `close:${fillId}`, terms), 'PROPOSED');
  close.accept(seller, `close:${fillId}`, terms);
}

test('settles current gross lots to wallet nets for either rate sign and preserves epoch evidence', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const worker = new SandboxFuturesSettlement(db, instrument);
  for (const owner of ['alice', 'bob', 'cara', 'dan', 'sue']) worker.issueSandbox(owner, owner, '100');
  const first = openLot(db, worker, 'alice', 'bob', 'long', '80', '0.6');
  openLot(db, worker, 'cara', 'alice', 'short', '70', '0.1');
  const latest = openLot(db, worker, 'dan', 'sue', 'latest', '90', '0.1');
  const close = new SandboxFuturesReductions(db);
  closeLot(close, 'alice', 'bob', first, '0.2', '80');
  closeLot(close, 'dan', 'sue', latest, '0.1', '90');

  const funding = new SandboxFuturesFunding(db);
  const owners = ['alice', 'bob', 'cara', 'dan', 'sue'];
  const before = owners.map((owner) => worker.balance(owner));
  const result = funding.settle('positive', '1');
  assert.deepEqual(result, {
    state: 'SETTLED', epochId: 'positive', ratePercent: '1', replayed: false,
    observedReference: { fillId: latest, price: '90' },
    payments: [
      { accountId: 'alice', amount: '-0.27' }, { accountId: 'bob', amount: '0.36' }, { accountId: 'cara', amount: '-0.09' },
    ],
  });
  assert.deepEqual(owners.map((owner) => worker.balance(owner).available), ['91.93', '93.96', '98.51', '100', '100']);
  assert.deepEqual(owners.map((owner) => worker.balance(owner).positionLocked), before.map(({ positionLocked }) => positionLocked));
  const negative = funding.settle('negative', '-1');
  assert.ok(negative.state === 'SETTLED');
  assert.deepEqual(negative.payments, [
    { accountId: 'alice', amount: '0.27' }, { accountId: 'bob', amount: '-0.36' }, { accountId: 'cara', amount: '0.09' },
  ]);
  assert.deepEqual(owners.map((owner) => worker.balance(owner)), before);
  const zero = funding.settle('zero', '-0.00');
  assert.ok(zero.state === 'SETTLED');
  assert.equal(zero.ratePercent, '0');
  assert.deepEqual(zero.payments, ['alice', 'bob', 'cara'].map((accountId) => ({ accountId, amount: '0' })));
  assert.deepEqual(owners.map((owner) => worker.balance(owner)), before);

  openLot(db, worker, 'dan', 'sue', 'new mark', '100', '0.1');
  assert.deepEqual(funding.settle('positive', '1.000'), { ...result, replayed: true });
  assert.throws(() => funding.settle('positive', '0.99'), /epoch rate conflict/);
  assert.equal(db.get<{ count: number }>("SELECT COUNT(*) AS count FROM exchange_futures_journal WHERE reference GLOB 'funding:*'")?.count, 4);
  assert.equal(db.get<{ count: number }>('SELECT COUNT(*) AS count FROM exchange_futures_funding_epochs')?.count, 3);
  assert.deepEqual(worker.reconcile(), []);
});

test('missing reference or invalid rate cannot move collateral, and fractional dust creates no payouts', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const worker = new SandboxFuturesSettlement(db, instrument);
  const funding = new SandboxFuturesFunding(db);
  for (const bad of ['1.01', '-1.01', '1e-2', 'NaN']) {
    assert.throws(() => funding.settle('bounded', bad), /Invalid offline futures funding epoch or rate/);
  }
  assert.deepEqual(funding.settle('missing-mark', '1'), { state: 'UNAVAILABLE', reason: 'NO_COMMITTED_FILL' });
  assert.equal(db.get<{ count: number }>('SELECT COUNT(*) AS count FROM exchange_futures_funding_epochs')?.count, 0);
  for (const owner of ['buyer', 'seller']) worker.issueSandbox(owner, owner, '100');
  const latest = openLot(db, worker, 'buyer', 'seller', 'small', '1', '0.01');
  const dust = funding.settle('missing-mark', '1');
  assert.deepEqual(dust, {
    state: 'SETTLED', epochId: 'missing-mark', ratePercent: '1', replayed: false,
    observedReference: { fillId: latest, price: '1' },
    payments: [{ accountId: 'buyer', amount: '0' }, { accountId: 'seller', amount: '0' }],
  });
  assert.equal(db.get<{ count: number }>("SELECT COUNT(*) AS count FROM exchange_futures_journal WHERE reference GLOB 'funding:*'")?.count, 0);
  assert.deepEqual(worker.reconcile(), []);
});

test('a wallet with equal opposing positions owes no available funds for the epoch', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const worker = new SandboxFuturesSettlement(db, instrument);
  worker.issueSandbox('hedged', 'hedged', '4');
  worker.issueSandbox('buyer', 'buyer', '100');
  worker.issueSandbox('seller', 'seller', '100');
  openLot(db, worker, 'hedged', 'seller', 'long', '100', '0.1');
  openLot(db, worker, 'buyer', 'hedged', 'short', '100', '0.1');
  const before = worker.balance('hedged');
  assert.equal(before.available, '0');
  const result = new SandboxFuturesFunding(db).settle('net', '1');
  assert.ok(result.state === 'SETTLED');
  assert.deepEqual(result.payments, [
    { accountId: 'buyer', amount: '-0.1' }, { accountId: 'hedged', amount: '0' }, { accountId: 'seller', amount: '0.1' },
  ]);
  assert.deepEqual(worker.balance('hedged'), before);
  assert.deepEqual(worker.reconcile(), []);
});

test('insufficient available funds or a failed receipt aborts the whole batch and permits one durable replay', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'veltrix-offline-futures-funding-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'futures.sqlite');
  const db = openDatabase(path);
  try {
    const worker = new SandboxFuturesSettlement(db, instrument);
    worker.issueSandbox('alice', 'alice', '100');
    worker.issueSandbox('bob', 'bob', '2');
    worker.issueSandbox('sue', 'sue', '100');
    openLot(db, worker, 'alice', 'sue', 'funded', '100', '0.1');
    openLot(db, worker, 'bob', 'sue', 'underfunded', '100', '0.1');
    const funding = new SandboxFuturesFunding(db);
    const before = ['alice', 'bob', 'sue'].map((owner) => worker.balance(owner));
    assert.deepEqual(before[1], { available: '0', orderLocked: '0', positionLocked: '2' });
    assert.throws(() => funding.settle('epoch', '1'), /Insufficient available collateral/);
    assert.deepEqual(['alice', 'bob', 'sue'].map((owner) => worker.balance(owner)), before);
    assert.equal(db.get<{ count: number }>('SELECT COUNT(*) AS count FROM exchange_futures_funding_epochs')?.count, 0);
    worker.issueSandbox('bob-top-up', 'bob', '0.1');
    db.exec(`CREATE TEMP TRIGGER fail_epoch BEFORE INSERT ON exchange_futures_funding_epochs
      BEGIN SELECT RAISE(ABORT, 'fixture rollback'); END`);
    assert.throws(() => funding.settle('epoch', '1'), /fixture rollback/);
    assert.equal(worker.balance('alice').available, '98');
    assert.equal(worker.balance('bob').available, '0.1');
    assert.equal(worker.balance('sue').available, '96');
    assert.equal(db.get<{ count: number }>("SELECT COUNT(*) AS count FROM exchange_futures_journal WHERE reference = 'funding:epoch'")?.count, 0);
    assert.deepEqual(worker.reconcile(), []);
  } finally {
    db.close();
  }
  const restored = openDatabase(path);
  try {
    const worker = new SandboxFuturesSettlement(restored, instrument);
    const funding = new SandboxFuturesFunding(restored);
    const settled = funding.settle('epoch', '1');
    assert.ok(settled.state === 'SETTLED');
    assert.deepEqual(settled.payments, [
      { accountId: 'alice', amount: '-0.1' }, { accountId: 'bob', amount: '-0.1' }, { accountId: 'sue', amount: '0.2' },
    ]);
    assert.deepEqual(funding.settle('epoch', '1.00'), { ...settled, replayed: true });
    assert.equal(worker.balance('alice').available, '97.9');
    assert.equal(worker.balance('bob').available, '0');
    assert.equal(worker.balance('sue').available, '96.2');
    assert.equal(restored.get<{ count: number }>('SELECT COUNT(*) AS count FROM exchange_futures_funding_epochs')?.count, 1);
    assert.equal(restored.get<{ count: number }>("SELECT COUNT(*) AS count FROM exchange_futures_journal WHERE reference = 'funding:epoch'")?.count, 2);
    assert.deepEqual(worker.reconcile(), []);
  } finally {
    restored.close();
  }
});
