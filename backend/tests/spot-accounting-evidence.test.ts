import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDatabase } from '../src/db/database.ts';
import { SandboxSpot } from '../src/exchange/sandbox-spot.ts';
import { parseSpotAccountingReport } from '../../mobile/src/api/spotAccountingEvidence.ts';
import { SpotLedger } from '../src/exchange/spot-ledger.ts';

const btc = { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', tickSize: '0.01', quantityStep: '0.001', minNotional: '1' };
const eth = { ...btc, symbol: 'ETHUSDT', base: 'ETH' };
const NOW = 1700000000000;
function setup(t: { after(fn: () => void): void }) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const spot = new SandboxSpot(db, [btc, eth], () => NOW);
  for (const id of ['alice', 'bob', 'charlie']) {
    db.run('INSERT INTO users (id,email,display_name,password_hash,created_at,updated_at,password_changed_at) VALUES (?,?,?,?,?,?,?)',
      id, id + '@example.test', 'T', 'x', 1, 1, 1);
    spot.fund(id);
  }
  let request = 0;
  function place(user: string, side: 'BUY' | 'SELL', symbol = btc.symbol, quantity = '0.2', limitPrice = '100') {
    const result = spot.enqueue(user, 'req-' + ++request, { kind: 'place', symbol, side, quantity, limitPrice, tif: 'GTC' });
    spot.processBatch();
    return result.sequence;
  }
  function ready(user: string, symbol = btc.symbol) {
    const result = spot.accountingEvidence(user, symbol);
    assert.equal(result.kind, 'ready');
    if (result.kind !== 'ready') throw Error(result.reason);
    return result.evidence;
  }
  return { db, spot, place, ready };
}
test('registration evidence preserves unknown cost, exact quantities and owner isolation', t => {
  const { ready, place } = setup(t);
  const before = ready('alice');
  assert.deepEqual(before.openingLots, [{ quantity: '1', quoteCost: null }]);
  assert.equal(before.closingQuantity, '1');
  assert.deepEqual(before.executions, { items: [], nextCursor: null });
  assert.equal(before.mark, null);
  place('bob', 'SELL');
  place('charlie', 'BUY');
  const alice = ready('alice');
  assert.deepEqual(alice.executions.items, []);
  assert.equal(alice.closingQuantity, '1');
  assert.equal(alice.mark?.price, '100');
});
test('actual settled buy/sell fees and shared quote across markets reconcile, preserving reservations', t => {
  const { spot, place, ready } = setup(t);
  place('bob', 'SELL');
  place('alice', 'BUY');
  place('bob', 'BUY', btc.symbol, '0.1', '120');
  place('alice', 'SELL', btc.symbol, '0.1', '120');
  place('bob', 'SELL', eth.symbol);
  place('alice', 'BUY', eth.symbol);
  const orderId = place('alice', 'SELL', btc.symbol, '0.3', '150');
  const evidence = ready('alice');
  assert.equal(evidence.closingQuantity, '1.0996');
  assert.deepEqual(evidence.executions.items.map(x => [x.side, x.quantity, x.fee, x.feeAsset]),
    [['SELL', '0.1', '0.024', 'USDT'], ['BUY', '0.2', '0.0004', 'BTC']]);
  assert.equal(ready('alice', eth.symbol).closingQuantity, '1.1996');
  assert.equal(ready('bob').closingQuantity, '0.8999');
  spot.enqueue('alice', 'cancel', { kind: 'cancel', symbol: btc.symbol, orderId });
  spot.processBatch();
  assert.deepEqual(ready('alice'), evidence);
});
test('unsupported non-signup issuance is rejected, including balanced unknown funding', t => {
  const { db, spot, ready } = setup(t);
  assert.equal(ready('alice').verifiedCompleteHistory, true);
  new SpotLedger(db).issueSandbox('fixture:extra', 'alice', 'BTC', '0.5');
  assert.deepEqual(spot.accountingEvidence('alice', btc.symbol), { kind: 'unavailable', reason: 'UNSUPPORTED_JOURNAL' });
  assert.equal(ready('bob').closingQuantity, '1');
});
test('trade row divergence and balance projection divergence fail closed', t => {
  const { db, spot, place } = setup(t);
  place('bob', 'SELL');
  place('alice', 'BUY');
  db.run("UPDATE exchange_spot_trades SET taker_fee = '0.0005'");
  assert.deepEqual(spot.accountingEvidence('alice', btc.symbol), { kind: 'unavailable', reason: 'JOURNAL_MISMATCH' });
  db.run("UPDATE exchange_spot_trades SET taker_fee = '0.0004'");
  db.run("UPDATE exchange_spot_balances SET amount = '3' WHERE account_id = 'alice' AND asset = 'BTC' AND bucket = 'AVAILABLE'");
  assert.deepEqual(spot.accountingEvidence('alice', btc.symbol), { kind: 'unavailable', reason: 'BALANCE_MISMATCH' });
});
test('missing trade is not treated as complete merely because journal and projected balances agree', t => {
  const { db, spot, place } = setup(t);
  place('bob', 'SELL');
  place('alice', 'BUY');
  db.run('DELETE FROM exchange_spot_trades');
  assert.deepEqual(spot.accountingEvidence('alice', btc.symbol), { kind: 'unavailable', reason: 'JOURNAL_MISMATCH' });
});
test('suspended and absent users are rejected; unknown market is unavailable', t => {
  const { db, spot } = setup(t);
  assert.deepEqual(spot.accountingEvidence('alice', 'DOGEUSDT'), { kind: 'unavailable', reason: 'UNKNOWN_MARKET' });
  assert.throws(() => spot.accountingEvidence('absent', btc.symbol));
  db.run("UPDATE users SET suspended_at = ? WHERE id = 'alice'", NOW);
  assert.throws(() => spot.accountingEvidence('alice', btc.symbol));
});
test('journal access uses both owner indexes and bounded history fails without partial evidence', t => {
  const { db, spot } = setup(t);
  const plan = db.all<{ detail: string }>('EXPLAIN QUERY PLAN SELECT reference, asset FROM exchange_spot_journal WHERE from_account = ? OR to_account = ? LIMIT ?', 'alice', 'alice', 4097);
  assert.match(plan.map(row => row.detail).join('\n'), /exchange_spot_journal_from_account/);
  assert.match(plan.map(row => row.detail).join('\n'), /exchange_spot_journal_to_account/);
  db.transaction(() => {
    for (let i = 1; i <= 4097; i++) {
      db.run('INSERT INTO exchange_spot_journal VALUES (?,0,?,?,?,?,?,?)',
        'command:' + i, 'BTC', 'alice', 'AVAILABLE', 'alice', 'LOCKED', '0.001');
    }
  });
  assert.deepEqual(spot.accountingEvidence('alice', btc.symbol), { kind: 'unavailable', reason: 'HISTORY_LIMIT' });
});
test('complete evidence is available at 200 executions, never at 201', t => {
  const { spot, place, ready } = setup(t);
  for (let i = 0; i < 200; i++) {
    place(i % 2 ? 'alice' : 'bob', 'SELL', btc.symbol, '0.01');
    place(i % 2 ? 'bob' : 'alice', 'BUY', btc.symbol, '0.01');
  }
  assert.equal(ready('alice').executions.items.length, 200);
  place('bob', 'SELL', btc.symbol, '0.01');
  place('alice', 'BUY', btc.symbol, '0.01');
  assert.deepEqual(spot.accountingEvidence('alice', btc.symbol), { kind: 'unavailable', reason: 'HISTORY_LIMIT' });
});

test('actual settled SQLite evidence passes the client FIFO wire decoder', t => {
  const { spot, place } = setup(t);
  place('bob', 'SELL');
  place('alice', 'BUY');
  const wire = JSON.parse(JSON.stringify(spot.accountingEvidence('alice', btc.symbol))) as unknown;
  const report = parseSpotAccountingReport(wire, btc.symbol);
  assert.equal(report?.kind, 'ready');
  if (report?.kind !== 'ready') throw Error('missing report');
  assert.equal(report.knownRemainingQuantity, '0.1996');
  assert.equal(report.unknownRemainingQuantity, '1');
  assert.equal(report.remainingKnownCost, '20');
  assert.equal(report.unrealized, null);
});
