import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDatabase } from '../src/db/database.ts';
import type { Database } from '../src/db/database.ts';
import { SandboxFuturesReductions } from '../src/exchange/futures-reduction.ts';
import { projectOfflineFuturesRisk } from '../src/exchange/futures-risk.ts';
import { SandboxFuturesSettlement } from '../src/exchange/futures-settlement.ts';

const instrument = {
  symbol: 'BTCUSDT-PERP', tickSize: '0.01', lotSize: '0.01',
  minPrice: '1', maxPrice: '100', leverage: 5, feePercent: '0.1', quoteScale: 2,
};

function openLot(db: Database, worker: SandboxFuturesSettlement, buyer: string, seller: string, key: string, price = '80', quantity = '0.1') {
  worker.enqueue(seller, `${key}:sell`, { kind: 'place', side: 'SELL', limitPrice: price, quantity });
  worker.processNext();
  const { sequence } = worker.enqueue(buyer, `${key}:buy`, { kind: 'place', side: 'BUY', limitPrice: price, quantity });
  assert.equal(worker.processNext(), sequence);
  return db.get<{ id: string }>('SELECT CAST(id AS TEXT) AS id FROM exchange_futures_fills WHERE taker_seq = ?', sequence)!.id;
}

function fixture(db: Database) {
  const worker = new SandboxFuturesSettlement(db, instrument);
  for (const owner of ['buyer', 'seller', 'otherBuyer', 'otherSeller']) worker.issueSandbox(owner, owner, '100');
  const fillId = openLot(db, worker, 'buyer', 'seller', 'entry');
  return { worker, fillId, close: new SandboxFuturesReductions(db) };
}

test('paired partial and final reductions conserve collateral and maintain historical risk', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const { worker, fillId, close } = fixture(db);
  const partial = { fillId, quantity: '0.04', closePrice: '90' };
  assert.equal(close.propose('buyer', 'partial', partial), 'PROPOSED');
  assert.deepEqual(worker.balance('buyer'), { available: '98.39', orderLocked: '0', positionLocked: '1.6' });
  assert.deepEqual(close.accept('seller', 'partial', partial), {
    releasedMarginPerSide: '0.64', longPnl: '0.4', remainingQuantity: '0.06', remainingMarginPerSide: '0.96',
  });
  assert.deepEqual(worker.balance('buyer'), { available: '99.43', orderLocked: '0', positionLocked: '0.96' });
  assert.deepEqual(worker.balance('seller'), { available: '98.63', orderLocked: '0', positionLocked: '0.96' });
  assert.deepEqual(worker.reconcile(), []);
  const original = projectOfflineFuturesRisk(db, 'buyer', fillId);
  assert.ok(original.state === 'AVAILABLE');
  assert.equal(original.grossLong.quantity, '0.1');
  const mark = openLot(db, worker, 'otherBuyer', 'otherSeller', 'mid', '85', '0.01');
  const feesBeforeFinal = db.get<{ amount: string }>("SELECT amount FROM exchange_futures_balances WHERE account_id = '@fees'")?.amount;
  const mid = projectOfflineFuturesRisk(db, 'buyer', mark);
  assert.ok(mid.state === 'AVAILABLE');
  assert.equal(mid.grossLong.quantity, '0.06');
  assert.equal(mid.lockedInitialMargin, '0.96');
  assert.equal(mid.maintenanceRequirement, '0.03');
  assert.equal(mid.unrealizedPnl, '0.3');

  const final = { fillId, quantity: '0.06', closePrice: '75' };
  assert.equal(close.propose('seller', 'final', final), 'PROPOSED');
  assert.deepEqual(close.accept('buyer', 'final', final), {
    releasedMarginPerSide: '0.96', longPnl: '-0.3', remainingQuantity: '0', remainingMarginPerSide: '0',
  });
  assert.deepEqual(worker.balance('buyer'), { available: '100.09', orderLocked: '0', positionLocked: '0' });
  assert.deepEqual(worker.balance('seller'), { available: '99.89', orderLocked: '0', positionLocked: '0' });
  assert.equal(feesBeforeFinal, '0.04');
  assert.equal(db.get<{ amount: string }>("SELECT amount FROM exchange_futures_balances WHERE account_id = '@fees'")?.amount, feesBeforeFinal);
  const after = openLot(db, worker, 'otherBuyer', 'otherSeller', 'post', '91', '0.01');
  const current = projectOfflineFuturesRisk(db, 'buyer', after);
  assert.ok(current.state === 'AVAILABLE');
  assert.deepEqual(current.grossLong, { positionLots: 0, quantity: '0' });
  assert.equal(current.lockedInitialMargin, '0');
  assert.deepEqual(projectOfflineFuturesRisk(db, 'buyer', mark), mid);
  assert.deepEqual(worker.reconcile(), []);
});

test('requires both owners and matching terms, and refuses cancelled, stale or unfunded proposals', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const { worker, fillId, close } = fixture(db);
  const terms = { fillId, quantity: '0.1', closePrice: '80' };
  openLot(db, worker, 'otherBuyer', 'seller', 'different-lot', '80', '0.2');
  assert.equal(worker.balance('seller').positionLocked, '4.8');
  const before = worker.balance('buyer');
  assert.throws(() => close.propose('otherBuyer', 'unowned', terms), /No owned paired futures lot/);
  assert.throws(() => close.propose('buyer', 'bad-price', { ...terms, closePrice: '100.01' }), /Invalid futures reduction terms/);
  close.propose('buyer', 'cancelled', terms);
  assert.throws(() => close.accept('buyer', 'cancelled', terms), /opposing wallet/);
  assert.throws(() => close.accept('otherBuyer', 'cancelled', terms), /No owned paired futures lot/);
  assert.throws(() => close.accept('seller', 'cancelled', { ...terms, quantity: '0.09' }), /terms conflict/);
  assert.throws(() => close.cancel('seller', 'cancelled'), /No owned futures reduction offer/);
  close.cancel('buyer', 'cancelled');
  assert.equal(close.propose('buyer', 'cancelled', terms), 'CANCELLED');
  assert.throws(() => close.accept('seller', 'cancelled', terms), /No active futures reduction offer/);
  const unfunded = { ...terms, closePrice: '100' };
  close.propose('buyer', 'unfunded', unfunded);
  assert.throws(() => close.accept('seller', 'unfunded', unfunded), /exceeds released isolated margin/);
  assert.deepEqual(worker.balance('buyer'), before);
  assert.equal(db.get<{ count: number }>('SELECT COUNT(*) AS count FROM exchange_futures_reductions')?.count, 0);

  close.propose('buyer', 'stale', terms);
  close.propose('buyer', 'wins', terms);
  close.accept('seller', 'wins', { ...terms, quantity: '0.10', closePrice: '80.00' });
  assert.throws(() => close.accept('seller', 'stale', terms), /exceeds remaining quantity/);
  assert.throws(() => close.cancel('buyer', 'wins'), /already settled/);
  assert.deepEqual(worker.reconcile(), []);
});

test('an aborted reduction releases neither side and replays exactly once across reopening', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'veltrix-offline-futures-reduction-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'futures.sqlite');
  const db = openDatabase(path);
  let terms: { fillId: string; quantity: string; closePrice: string };
  try {
    const { worker, fillId, close } = fixture(db);
    // At quote precision 2 this signed PnL of 0.0001 transfers zero in either direction.
    terms = { fillId, quantity: '0.01', closePrice: '80.01' };
    close.propose('buyer', 'replay', terms);
    db.exec(`CREATE TEMP TRIGGER fail_reduction BEFORE INSERT ON exchange_futures_reductions
      BEGIN SELECT RAISE(ABORT, 'fixture rollback'); END`);
    assert.throws(() => close.accept('seller', 'replay', terms), /fixture rollback/);
    assert.deepEqual(worker.balance('buyer'), { available: '98.39', orderLocked: '0', positionLocked: '1.6' });
    assert.deepEqual(worker.balance('seller'), worker.balance('buyer'));
    assert.equal(db.get<{ count: number }>("SELECT COUNT(*) AS count FROM exchange_futures_journal WHERE reference = 'reduction:replay'")?.count, 0);
    assert.deepEqual(worker.reconcile(), []);
  } finally {
    db.close();
  }
  const restored = openDatabase(path);
  try {
    const worker = new SandboxFuturesSettlement(restored, instrument);
    const close = new SandboxFuturesReductions(restored);
    const receipt = {
      releasedMarginPerSide: '0.16', longPnl: '0', remainingQuantity: '0.09', remainingMarginPerSide: '1.44',
    };
    assert.deepEqual(close.accept('seller', 'replay', terms), receipt);
    assert.deepEqual(close.accept('seller', 'replay', terms), receipt);
    assert.equal(close.propose('buyer', 'replay', terms), 'SETTLED');
    assert.equal(restored.get<{ count: number }>('SELECT COUNT(*) AS count FROM exchange_futures_reductions')?.count, 1);
    assert.equal(restored.get<{ count: number }>("SELECT COUNT(*) AS count FROM exchange_futures_journal WHERE reference = 'reduction:replay'")?.count, 2);
    assert.deepEqual(worker.reconcile(), []);
  } finally {
    restored.close();
  }
});
