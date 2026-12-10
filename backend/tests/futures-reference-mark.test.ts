import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { openDatabase } from '../src/db/database.ts';
import { reviewOfflineFuturesLiquidation } from '../src/exchange/futures-liquidation-review.ts';
import { readOfflineFuturesReferenceMark } from '../src/exchange/futures-reference-mark.ts';
import { SandboxFuturesReductions } from '../src/exchange/futures-reduction.ts';
import { SandboxFuturesSettlement } from '../src/exchange/futures-settlement.ts';
import { SpotCommandQueue } from '../src/exchange/spot-command-queue.ts';
import { SpotLedger } from '../src/exchange/spot-ledger.ts';
import { SpotSettlement } from '../src/exchange/spot-settlement.ts';

function scenario(t: TestContext) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  let time = 9_999;
  const futures = new SandboxFuturesSettlement(db, {
    symbol: 'BTCUSDT-PERP', tickSize: '0.01', lotSize: '1', minPrice: '1',
    maxPrice: '1000', leverage: 5, feePercent: '0.05', quoteScale: 2,
  });
  futures.issueSandbox('futures-seller-credit', 'seller', '1000');
  futures.issueSandbox('futures-buyer-credit', 'buyer', '1000');
  const terms = { kind: 'place', limitPrice: '100', quantity: '1' } as const;
  const ask = futures.enqueue('seller', 'futures-sell', { ...terms, side: 'SELL' });
  assert.equal(futures.processNext(), ask.sequence);
  const bid = futures.enqueue('buyer', 'futures-buy', { ...terms, side: 'BUY' });
  assert.equal(futures.processNext(), bid.sequence);
  const ledger = new SpotLedger(db);
  ledger.issueSandbox('mark-seller-credit', 'seller', 'BTC', '30');
  ledger.issueSandbox('mark-buyer-credit', 'buyer', 'USDT', '30000');
  const queue = new SpotCommandQueue(db, () => time);
  const settlement = new SpotSettlement(db, {
    symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', tickSize: '0.01', quantityStep: '1', minNotional: '1',
  }, () => time);
  const trade = (price: string) => {
    time += 1;
    const terms = { kind: 'place', symbol: 'BTCUSDT', limitPrice: price, quantity: '1' } as const;
    const offer = queue.enqueue('seller', 'sell-' + time, { ...terms, side: 'SELL', tif: 'GTC' });
    assert.equal(settlement.processNext(), offer.sequence);
    const take = queue.enqueue('buyer', 'buy-' + time, { ...terms, side: 'BUY', tif: 'IOC' });
    assert.equal(settlement.processNext(), take.sequence);
  };
  const markAt = (price: string) => {
    // Let old observations expire before establishing a distinct committed sample.
    time += 60_000;
    for (let index = 0; index < 3; index++) trade(price);
    return time;
  };
  return { db, futures, trade, markAt, now: () => time };
}

test('fresh committed Spot executions drive read-only liquidation assessment of matched futures lots', t => {
  const { db, futures, trade, now } = scenario(t);
  trade('79.99');
  assert.deepEqual(readOfflineFuturesReferenceMark(db, now()), {
    state: 'UNAVAILABLE', reason: 'INSUFFICIENT_SPOT_TRADES',
  });
  trade('80');
  trade('900');
  const time = now();

  db.exec('PRAGMA query_only = ON');
  const mark = readOfflineFuturesReferenceMark(db, time);
  assert.equal(mark.state, 'AVAILABLE');
  if (mark.state === 'AVAILABLE') {
    assert.equal(mark.price, '80');
    assert.equal(mark.spotSymbol, 'BTCUSDT');
    assert.equal(mark.tradeSequences.length, 3);
    assert.equal(mark.asOf, time);
  }
  assert.deepEqual(reviewOfflineFuturesLiquidation(db, 'buyer', time), {
    state: 'AVAILABLE', mark, positions: [{
      fillId: '1', side: 'LONG', quantity: '1', equity: '0',
      maintenanceMargin: '0.5', belowMaintenance: true, shortfall: '0',
    }],
  });
  assert.deepEqual(reviewOfflineFuturesLiquidation(db, 'seller', time), {
    state: 'AVAILABLE', mark, positions: [{
      fillId: '1', side: 'SHORT', quantity: '1', equity: '40',
      maintenanceMargin: '0.5', belowMaintenance: false, shortfall: '0',
    }],
  });
  assert.deepEqual(readOfflineFuturesReferenceMark(db, time - 1), {
    state: 'UNAVAILABLE', reason: 'INVALID_EVIDENCE',
  });
  assert.deepEqual(reviewOfflineFuturesLiquidation(db, 'buyer', time + 60_000), {
    state: 'UNAVAILABLE', reason: 'INSUFFICIENT_SPOT_TRADES',
  });
  db.exec('PRAGMA query_only = OFF');
  assert.equal(futures.balance('buyer').positionLocked, '20');
  db.run("UPDATE exchange_spot_outbox SET payload = json_set(payload, '$.price', '81') WHERE payload ->> '$.kind' = 'trade'");
  assert.deepEqual(readOfflineFuturesReferenceMark(db, time), { state: 'UNAVAILABLE', reason: 'INVALID_EVIDENCE' });
});

test('liquidation defers across a deficit and on a halt, then conserves funds and records fresh evidence', t => {
  const { db, futures, markAt, now } = scenario(t);
  let open = true;
  const close = new SandboxFuturesReductions(db, () => ({ isOpen: () => open }));
  assert.deepEqual(close.liquidate('buyer', '1', now()), { state: 'UNAVAILABLE', reason: 'INSUFFICIENT_SPOT_TRADES' });
  assert.deepEqual(close.liquidate('buyer', '1', markAt('79.99')), { state: 'DEFERRED', reason: 'DEFICIT' });
  assert.equal(futures.balance('buyer').positionLocked, '20');
  assert.equal(db.get('SELECT * FROM exchange_futures_risk_exits'), undefined);
  open = false;
  assert.deepEqual(close.liquidate('buyer', '1', markAt('80')), { state: 'DEFERRED', reason: 'HALTED' });
  open = true;
  const result = close.liquidate('buyer', '1', now());
  assert.deepEqual(result, { state: 'SETTLED', trigger: 'LIQUIDATION', closePrice: '80', replayed: false,
    receipt: { releasedMarginPerSide: '20', longPnl: '-20', remainingQuantity: '0', remainingMarginPerSide: '0' } });
  assert.deepEqual(close.liquidate('seller', '1', now() + 60_000), { ...result, replayed: true });
  assert.deepEqual(futures.reconcile(), []);
  assert.equal(futures.balance('buyer').available, '979.95');
  assert.equal(futures.balance('seller').available, '1019.95');
  assert.equal(db.get('SELECT observed_at, json_array_length(trade_sequences) AS observations FROM exchange_futures_risk_exits')?.observations, 3);
});

for (const [price, trigger, pnl] of [['90', 'STOP_LOSS', '-10'], ['110', 'TAKE_PROFIT', '10']] as const) {
  test(`paired consent triggers ${trigger} exactly once at the committed mark`, t => {
    const { db, futures, markAt, now } = scenario(t);
    const close = new SandboxFuturesReductions(db);
    const terms = { fillId: '1', stopLoss: '91', takeProfit: '109' };
    markAt('100');
    close.proposeProtection('buyer', 'bracket', terms, now());
    assert.deepEqual(close.executeProtection('bracket', now()), { state: 'DEFERRED', reason: 'NOT_AUTHORIZED' });
    assert.throws(() => close.acceptProtection('buyer', 'bracket', terms, now()), /opposing wallet/);
    assert.throws(() => close.acceptProtection('seller', 'bracket', { ...terms, stopLoss: '92' }, now()), /terms conflict/);
    close.acceptProtection('seller', 'bracket', terms, now());
    assert.deepEqual(close.executeProtection('bracket', now()), { state: 'DEFERRED', reason: 'NO_TRIGGER' });
    const result = close.executeProtection('bracket', markAt(price));
    assert.deepEqual(result, { state: 'SETTLED', trigger, closePrice: price, replayed: false,
      receipt: { releasedMarginPerSide: '20', longPnl: pnl, remainingQuantity: '0', remainingMarginPerSide: '0' } });
    assert.deepEqual(close.executeProtection('bracket', now() + 60_000), { ...result, replayed: true });
    assert.deepEqual(futures.reconcile(), []);
  });
}
