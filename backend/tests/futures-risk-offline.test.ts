import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Decimal } from '../src/common/decimal.ts';
import { openDatabase } from '../src/db/database.ts';
import type { Database } from '../src/db/database.ts';
import { projectOfflineFuturesRisk } from '../src/exchange/futures-risk.ts';
import { SandboxFuturesSettlement } from '../src/exchange/futures-settlement.ts';

const instrument = {
  symbol: 'BTCUSDT-PERP', tickSize: '0.01', lotSize: '0.01',
  minPrice: '1', maxPrice: '100', leverage: 5, feePercent: '0.1', quoteScale: 2,
};

function fill(db: Database, worker: SandboxFuturesSettlement, buyer: string, seller: string, key: string, price: string, quantity: string) {
  worker.enqueue(seller, `${key}:sell`, { kind: 'place', side: 'SELL', limitPrice: price, quantity });
  worker.processNext();
  const { sequence } = worker.enqueue(buyer, `${key}:buy`, { kind: 'place', side: 'BUY', limitPrice: price, quantity });
  assert.equal(worker.processNext(), sequence);
  return db.get<{ id: string }>('SELECT CAST(id AS TEXT) AS id FROM exchange_futures_fills WHERE taker_seq = ?', sequence)!.id;
}

test('projects gross isolated positions, exact signed PnL and maintenance as of a committed mark', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const worker = new SandboxFuturesSettlement(db, instrument);
  for (const wallet of ['alice', 'bob', 'cara', 'markBuyer', 'markSeller']) worker.issueSandbox(wallet, wallet, '100');
  fill(db, worker, 'alice', 'bob', 'entry-long', '80', '0.15');
  fill(db, worker, 'cara', 'alice', 'entry-short', '90', '0.05');
  const markId = fill(db, worker, 'markBuyer', 'markSeller', 'mark', '85.37', '0.01');
  const laterMarkId = fill(db, worker, 'alice', 'bob', 'later', '95', '0.01');
  assert.equal(worker.balance('alice').positionLocked, '3.49');

  // SQLite refuses any write in the same connection used for projection.
  db.exec('PRAGMA query_only = ON');
  const alice = projectOfflineFuturesRisk(db, 'alice', markId);
  assert.deepEqual(alice, {
    state: 'AVAILABLE', symbol: 'BTCUSDT-PERP', observedMark: { fillId: markId, price: '85.37' },
    grossLong: { positionLots: 1, quantity: '0.15' }, grossShort: { positionLots: 1, quantity: '0.05' },
    lockedInitialMargin: '3.3', unrealizedPnl: '1.037', maintenanceRequirement: '0.09',
  });
  const bob = projectOfflineFuturesRisk(db, 'bob', markId);
  const cara = projectOfflineFuturesRisk(db, 'cara', markId);
  assert.ok(alice.state === 'AVAILABLE' && bob.state === 'AVAILABLE' && cara.state === 'AVAILABLE');
  assert.equal(bob.unrealizedPnl, '-0.8055');
  assert.equal(cara.unrealizedPnl, '-0.2315');
  const totalPnl = [alice, bob, cara].reduce((sum, view) => sum.add(Decimal.parse(view.unrealizedPnl)), Decimal.ZERO);
  assert.equal(totalPnl.toString(), '0');
  const latest = projectOfflineFuturesRisk(db, 'alice', laterMarkId);
  assert.ok(latest.state === 'AVAILABLE');
  assert.deepEqual(latest.grossLong, { positionLots: 2, quantity: '0.16' });
  assert.equal(latest.lockedInitialMargin, '3.49');
  assert.equal(latest.unrealizedPnl, '2');
});

test('requires a committed mark and leaves an empty wallet projection at zero', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const worker = new SandboxFuturesSettlement(db, instrument);
  for (const wallet of ['alice', 'bob']) worker.issueSandbox(wallet, wallet, '100');
  const unavailable = { state: 'UNAVAILABLE', reason: 'MARK_NOT_FOUND' };
  assert.deepEqual(projectOfflineFuturesRisk(db, 'alice', '1'), unavailable);
  const markId = fill(db, worker, 'alice', 'bob', 'mark', '80', '0.01');
  const pending = worker.enqueue('alice', 'pending', { kind: 'place', side: 'BUY', limitPrice: '90', quantity: '0.01' });
  for (const id of ['', '01', '9223372036854775808', pending.sequence]) {
    assert.deepEqual(projectOfflineFuturesRisk(db, 'alice', id), unavailable);
  }
  assert.deepEqual(projectOfflineFuturesRisk(db, 'empty', markId), {
    state: 'AVAILABLE', symbol: 'BTCUSDT-PERP', observedMark: { fillId: markId, price: '80' },
    grossLong: { positionLots: 0, quantity: '0' }, grossShort: { positionLots: 0, quantity: '0' },
    lockedInitialMargin: '0', unrealizedPnl: '0', maintenanceRequirement: '0',
  });
});
