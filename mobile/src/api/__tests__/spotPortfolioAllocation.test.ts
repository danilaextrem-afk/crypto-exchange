import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { spotPortfolioAllocation } from '../spotPortfolioAllocation';
import { spotPortfolioValuation } from '../spotPortfolioValuation';
import type { SpotValuationSnapshot } from '../spotPortfolioValuation';

const now = 1796238244000;
const snapshot: SpotValuationSnapshot = {
  balances: [
    { asset: 'ETH', available: '1', locked: '0' },
    { asset: 'BTC', available: '0.5', locked: '0.5' },
    { asset: 'USDT', available: '1', locked: '0' },
  ],
  serverTime: now,
  valuation: { quoteAsset: 'USDT', marks: [
    { symbol: 'ETHUSDT', base: 'ETH', price: '1', executedAt: now },
    { symbol: 'BTCUSDT', base: 'BTC', price: '1', executedAt: now },
  ] },
};
const chart = (view: SpotValuationSnapshot) => spotPortfolioAllocation(spotPortfolioValuation(view)!);

test('equal shares use deterministic largest remainders and total exactly 100%', () => {
  const result = chart(snapshot)!;
  assert.equal(result.complete, true);
  assert.equal(result.subtotal, '3');
  assert.deepEqual(result.segments.map(row => [row.asset, row.basisPoints, row.value, row.colorIndex]), [
    ['BTC', 3334, '1', 0], ['ETH', 3333, '1', 1], ['USDT', 3333, '1', 2],
  ]);
  assert.equal(result.segments.reduce((sum, row) => sum + row.basisPoints, 0), 10000);
  assert.deepEqual(chart({ ...snapshot, balances: [...snapshot.balances].reverse() }), result);
});

test('partial allocations use priced subtotal only; unpriced assets never get a share', () => {
  const partial = chart({ ...snapshot, valuation: { ...snapshot.valuation!,
    marks: [{ ...snapshot.valuation!.marks[0]!, price: null, executedAt: null }, snapshot.valuation!.marks[1]!] } })!;
  assert.equal(partial.complete, false);
  assert.deepEqual(partial.unpricedAssets, ['ETH']);
  assert.equal(partial.subtotal, '2');
  assert.deepEqual(partial.segments.map(row => [row.asset, row.basisPoints, row.colorIndex]),
    [['BTC', 5000, 0], ['USDT', 5000, 2]]);
});

test('exact large values survive and positive dust is identified even at zero visual width', () => {
  const result = chart({ ...snapshot, balances: [
    { asset: 'ETH', available: '0.00000001', locked: '0' },
    { asset: 'BTC', available: '9007199254740993.01', locked: '0.00000001' },
    { asset: 'USDT', available: '0', locked: '0' },
  ] })!;
  assert.equal(result.subtotal, '9007199254740993.01000002');
  assert.deepEqual(result.segments.map(row => [row.asset, row.value, row.basisPoints, row.belowOneBasisPoint]), [
    ['BTC', '9007199254740993.01000001', 10000, false], ['ETH', '0.00000001', 0, true],
  ]);
});

test('asset colors stay stable across rank changes, and zero total does not draw a chart', () => {
  const ranked = chart({ ...snapshot, balances: [
    { asset: 'ETH', available: '5', locked: '0' },
    { asset: 'BTC', available: '2', locked: '0' },
    { asset: 'USDT', available: '3', locked: '0' },
  ] })!;
  assert.deepEqual(ranked.segments.map(row => [row.asset, row.basisPoints, row.colorIndex]),
    [['ETH', 5000, 1], ['USDT', 3000, 2], ['BTC', 2000, 0]]);
  const zero = chart({ ...snapshot, balances: snapshot.balances.map(row => ({ ...row, available: '0', locked: '0' })) });
  assert.equal(zero, null);
  assert.equal(spotPortfolioAllocation({ ...spotPortfolioValuation(snapshot)!, subtotal: '4' }), null);
});
