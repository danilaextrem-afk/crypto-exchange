import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDatabase } from '../src/db/database.ts';
import { reviewOfflineFuturesLiquidation } from '../src/exchange/futures-liquidation-review.ts';
import { readOfflineFuturesReferenceMark } from '../src/exchange/futures-reference-mark.ts';
import { SandboxFuturesSettlement } from '../src/exchange/futures-settlement.ts';
import { SpotCommandQueue } from '../src/exchange/spot-command-queue.ts';
import { SpotLedger } from '../src/exchange/spot-ledger.ts';
import { SpotSettlement } from '../src/exchange/spot-settlement.ts';

test('fresh committed Spot executions drive read-only liquidation assessment of matched futures lots', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  let time = 10_000;
  assert.deepEqual(readOfflineFuturesReferenceMark(db, time), {
    state: 'UNAVAILABLE', reason: 'CONTRACT_NOT_CONFIGURED',
  });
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
  ledger.issueSandbox('mark-seller-credit', 'seller', 'BTC', '4');
  ledger.issueSandbox('mark-buyer-credit', 'buyer', 'USDT', '4000');
  const queue = new SpotCommandQueue(db, () => time);
  const settlement = new SpotSettlement(db, {
    symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', tickSize: '0.01', quantityStep: '1', minNotional: '1',
  }, () => time);
  const trade = (price: string) => {
    const terms = { kind: 'place', symbol: 'BTCUSDT', limitPrice: price, quantity: '1' } as const;
    const offer = queue.enqueue('seller', 'sell-' + price, { ...terms, side: 'SELL', tif: 'GTC' });
    assert.equal(settlement.processNext(), offer.sequence);
    const take = queue.enqueue('buyer', 'buy-' + price, { ...terms, side: 'BUY', tif: 'IOC' });
    assert.equal(settlement.processNext(), take.sequence);
  };
  trade('79.99');
  assert.deepEqual(readOfflineFuturesReferenceMark(db, time), {
    state: 'UNAVAILABLE', reason: 'INSUFFICIENT_SPOT_TRADES',
  });
  time += 1;
  trade('80');
  time += 1;
  trade('900');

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
});
