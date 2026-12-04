import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { parseIndependentSpotAccountView } from '../independentSpotAccount';
import { SPOT_MARK_MAX_AGE_MS, spotPortfolioValuation } from '../spotPortfolioValuation';

const now = 1796238244000;
const btc = { symbol: 'BTCUSDT', base: 'BTC', price: '100.01', executedAt: now - 10 };
const eth = { symbol: 'ETHUSDT', base: 'ETH', price: '2000', executedAt: now - 20 };
const wire = {
  balances: [
    { account: 'spot', asset: 'BTC', available: '0.1', locked: '0.2' },
    { account: 'spot', asset: 'ETH', available: '2', locked: '0' },
    { account: 'spot', asset: 'USDT', available: '100', locked: '50' },
  ],
  serverTime: now, orders: { items: [], nextCursor: null },
  valuation: { quoteAsset: 'USDT', marks: [btc, eth] },
};
const parse = (value: unknown) => parseIndependentSpotAccountView(value, 5);

test('values available and locked assets in their common quote using exact committed marks', () => {
  const report = spotPortfolioValuation(parse(wire)!)!;
  assert.equal(report.complete, true);
  assert.equal(report.subtotal, '4180.003');
  assert.equal(report.quoteAsset, 'USDT');
  assert.deepEqual(report.rows.map(row => [row.asset, row.quantity, row.status, row.value]),
    [['BTC', '0.3', 'fresh', '30.003'], ['ETH', '2', 'fresh', '4000'], ['USDT', '150', 'quote', '150']]);
});

test('missing, expired and future trades never inflate subtotal; cutoff uses server snapshot time', () => {
  for (const [mark, status] of [
    [{ ...eth, price: null, executedAt: null }, 'missing'],
    [{ ...eth, executedAt: now - SPOT_MARK_MAX_AGE_MS - 1 }, 'stale'],
    [{ ...eth, executedAt: now + 1 }, 'future'],
  ] as const) {
    const report = spotPortfolioValuation(parse({ ...wire, valuation: { quoteAsset: 'USDT', marks: [btc, mark] } })!)!;
    assert.equal(report.complete, false);
    assert.equal(report.unpriced, 1);
    assert.equal(report.subtotal, '180.003');
    assert.equal(report.rows[1]?.status, status);
    assert.equal(report.rows[1]?.value, null);
  }
  const atBoundary = spotPortfolioValuation(parse({ ...wire,
    valuation: { quoteAsset: 'USDT', marks: [btc, { ...eth, executedAt: now - SPOT_MARK_MAX_AGE_MS }] } })!)!;
  assert.equal(atBoundary.complete, true);
});

test('zero holdings do not make the total incomplete, and large/small decimal values stay exact', () => {
  const report = spotPortfolioValuation(parse({
    ...wire,
    balances: [{ ...wire.balances[0], available: '9007199254740993.01', locked: '0.00000001' },
      { ...wire.balances[1], available: '0' }, wire.balances[2]],
    valuation: { quoteAsset: 'USDT', marks: [{ ...btc, price: '0.00000001' }, { ...eth, price: null, executedAt: null }] },
  })!)!;
  assert.equal(report.complete, true);
  assert.equal(report.rows[1]?.status, 'zero');
  assert.equal(report.rows[1]?.value, '0');
  assert.equal(report.rows[0]?.value, '90071992.5474099301000001');
  assert.equal(report.subtotal, '90072142.5474099301000001');
});

test('rejects malformed, duplicate, mismatched and incomplete marks, while legacy responses do not guess a valuation', () => {
  const { valuation, ...legacy } = wire;
  assert.equal(spotPortfolioValuation(parse(legacy)!), null);
  for (const marks of [
    [btc, btc], [btc], [btc, { ...eth, symbol: 'ETHBTC' }],
    [btc, { ...eth, base: 'USDT', symbol: 'USDTUSDT' }],
    [btc, { ...eth, price: '0' }], [btc, { ...eth, price: '-1' }],
    [btc, { ...eth, price: null }], [btc, { ...eth, executedAt: null }],
    [btc, { ...eth, executedAt: -1 }], [btc, { ...eth, price: '1e3' }],
  ]) assert.equal(parse({ ...wire, valuation: { ...valuation, marks } }), null);
  assert.equal(parse({ ...wire, valuation: { ...valuation, quoteAsset: 'USD' } }), null);
});
