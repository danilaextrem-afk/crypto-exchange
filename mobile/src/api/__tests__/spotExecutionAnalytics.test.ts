import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { spotExecutionAnalytics, SPOT_ANALYTICS_LIMIT } from '../spotExecutionAnalytics';
import type { IndependentSpotExecution } from '../independentSpotAccount';

const base: IndependentSpotExecution = {
  id: '8', orderId: '9', symbol: 'BTCUSDT', side: 'BUY', role: 'taker',
  price: '10', quantity: '1', fee: '0.002', feeAsset: 'BTC', executedAt: 1796238244000,
};

test('summarizes fills by market and side, weights prices by executed quantity, groups fee assets', () => {
  const report = spotExecutionAnalytics({ items: [
    base,
    { ...base, id: '7', price: '20', quantity: '3', fee: '0.003', role: 'maker' },
    { ...base, id: '6', side: 'SELL', price: '30', quantity: '2', fee: '0.06', feeAsset: 'USDT', role: 'maker' },
    { ...base, id: '5', symbol: 'ETHUSDT', price: '2000', quantity: '0.1', fee: '0.0002', feeAsset: 'ETH' },
  ], nextCursor: null });
  assert.deepEqual(report, {
    count: 4, hasEarlier: false,
    markets: [
      { symbol: 'BTCUSDT', buy: { count: 2, quantity: '4', notional: '70', averagePrice: '17.5' },
        sell: { count: 1, quantity: '2', notional: '60', averagePrice: '30' }, maker: 2, taker: 1 },
      { symbol: 'ETHUSDT', buy: { count: 1, quantity: '0.1', notional: '200', averagePrice: '2000' },
        sell: { count: 0, quantity: '0', notional: '0', averagePrice: null }, maker: 0, taker: 1 },
    ],
    fees: [{ asset: 'BTC', amount: '0.005' }, { asset: 'ETH', amount: '0.0002' }, { asset: 'USDT', amount: '0.06' }],
  });
});

test('keeps gross notionals and sums exact beyond Number precision', () => {
  const report = spotExecutionAnalytics({ items: [
    { ...base, price: '9007199254740993.01', quantity: '0.00000001' },
    { ...base, id: '7', price: '0.01', quantity: '0.00000001' },
  ], nextCursor: null });
  assert.equal(report.markets[0]!.buy.quantity, '0.00000002');
  assert.equal(report.markets[0]!.buy.notional, '90071992.5474099302');
  assert.equal(report.fees[0]!.amount, '0.004');
});

test('weighted mean is finite for repeating decimals and does not zero out tiny prices', () => {
  const thirds = spotExecutionAnalytics({ items: [
    { ...base, price: '1', quantity: '1' }, { ...base, id: '7', price: '2', quantity: '2' },
  ], nextCursor: null });
  assert.match(thirds.markets[0]!.buy.averagePrice!, /^1\.66666666666+$/);
  const tiny = '0.000000000000000000000000000001';
  const report = spotExecutionAnalytics({ items: [{ ...base, price: tiny }], nextCursor: null });
  assert.equal(report.markets[0]!.buy.averagePrice, tiny);
});

test('reports an empty sample and explicitly distinguishes a bounded snapshot from complete history', () => {
  assert.deepEqual(spotExecutionAnalytics({ items: [], nextCursor: null }),
    { count: 0, hasEarlier: false, markets: [], fees: [] });
  const items = Array.from({ length: SPOT_ANALYTICS_LIMIT }, (_, i) => ({
    ...base, id: String(SPOT_ANALYTICS_LIMIT + 1 - i), quantity: '0.001', fee: '0.000001',
  }));
  const report = spotExecutionAnalytics({ items, nextCursor: items.at(-1)!.id });
  assert.equal(report.count, 200);
  assert.equal(report.hasEarlier, true);
  assert.equal(report.markets[0]!.buy.quantity, '0.2');
  assert.equal(report.markets[0]!.buy.notional, '2');
  assert.equal(report.fees[0]!.amount, '0.0002');
});
