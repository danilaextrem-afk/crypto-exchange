import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDatabase } from '../src/db/database.ts';
import { readOfflineFuturesReferenceMark } from '../src/exchange/futures-reference-mark.ts';
import { SandboxFuturesSettlement } from '../src/exchange/futures-settlement.ts';
import { SpotCommandQueue } from '../src/exchange/spot-command-queue.ts';
import { SpotLedger } from '../src/exchange/spot-ledger.ts';
import { SpotSettlement } from '../src/exchange/spot-settlement.ts';

test('futures reference takes the median of fresh committed Spot executions in a read-only snapshot', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  let time = 10_000;
  assert.deepEqual(readOfflineFuturesReferenceMark(db, time), {
    state: 'UNAVAILABLE', reason: 'CONTRACT_NOT_CONFIGURED',
  });
  new SandboxFuturesSettlement(db, {
    symbol: 'BTCUSDT-PERP', tickSize: '0.01', lotSize: '1', minPrice: '1',
    maxPrice: '1000', leverage: 5, feePercent: '0.05', quoteScale: 2,
  });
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
  trade('100.01');
  assert.deepEqual(readOfflineFuturesReferenceMark(db, time), {
    state: 'UNAVAILABLE', reason: 'INSUFFICIENT_SPOT_TRADES',
  });
  time += 1;
  trade('100.02');
  time += 1;
  trade('900');

  db.exec('PRAGMA query_only = ON');
  const mark = readOfflineFuturesReferenceMark(db, time);
  assert.equal(mark.state, 'AVAILABLE');
  if (mark.state === 'AVAILABLE') {
    assert.equal(mark.price, '100.02');
    assert.equal(mark.spotSymbol, 'BTCUSDT');
    assert.equal(mark.tradeSequences.length, 3);
    assert.equal(mark.asOf, time);
  }
  assert.deepEqual(readOfflineFuturesReferenceMark(db, time - 1), {
    state: 'UNAVAILABLE', reason: 'INVALID_EVIDENCE',
  });
  assert.deepEqual(readOfflineFuturesReferenceMark(db, time + 60_000), {
    state: 'UNAVAILABLE', reason: 'INSUFFICIENT_SPOT_TRADES',
  });
});
