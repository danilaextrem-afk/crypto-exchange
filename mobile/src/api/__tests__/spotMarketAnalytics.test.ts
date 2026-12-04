import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { spotMarketAnalytics } from '../spotMarketAnalytics';
import type { SpotCandle, SpotCandleWindow } from '../spotCandles';

const step = 3_600_000;
const bar = (i: number, close: string, volume = '0.1'): SpotCandle => ({
  openTime: i * step, open: close, high: close, low: close, close, volume,
});
const window = (candles: SpotCandle[]): SpotCandleWindow => ({
  from: 0, until: 24 * step, interval: '1h', candles,
});
test('period stats use only real OHLCV values and preserve exact quantity and price precision', () => {
  const data = window([
    { ...bar(0, '9007199254740993.02', '0.00000001'), open: '9007199254740993.01', low: '9007199254740993.01' },
    { ...bar(3, '9007199254740993.03', '0.00000002'), high: '9007199254740993.04' },
  ]);
  const stats = spotMarketAnalytics(data)!;
  assert.equal(stats.open, '9007199254740993.01');
  assert.equal(stats.last, '9007199254740993.03');
  assert.equal(stats.high, '9007199254740993.04');
  assert.equal(stats.low, '9007199254740993.01');
  assert.equal(stats.volume, '0.00000003');
  assert.equal(stats.populatedBuckets, 2);
  assert.deepEqual(stats.points.map(p => p.volumePercent), [50, 100]);
  assert.equal(spotMarketAnalytics(window([])), null);
});
test('price change uses first traded open and last traded close, including a negative result', () => {
  const summary = spotMarketAnalytics(window([bar(0, '100'), bar(2, '90')]))!;
  assert.equal(summary.changePercent, '-10.00');
  assert.equal(spotMarketAnalytics(window([bar(0, '100'), bar(2, '110')]))!.changePercent, '+10.00');
  assert.equal(spotMarketAnalytics(window([bar(0, '100')]))!.changePercent, '0.00');
});
test('SMA warm-up and exact averaging across contiguous candles', () => {
  const analytics = spotMarketAnalytics(window(Array.from({ length: 16 }, (_, i) => bar(i, String(i + 1)))))!;
  assert.equal(analytics.points[5]?.sma7, null);
  assert.equal(analytics.points[6]?.sma7, '4');
  assert.equal(analytics.points[13]?.sma14, '7.5');
  assert.equal(analytics.points[15]?.sma7, '13');
  assert.equal(analytics.points[13]?.rsi14, null);
  assert.equal(analytics.points[14]?.rsi14, '100.00');
});
test('RSI Wilder smoothing is exact and handles declining and flat markets', () => {
  const mixed = Array.from({ length: 16 }, (_, i) => bar(i, String(100 + (i % 2))));
  assert.equal(spotMarketAnalytics(window(mixed))!.points[14]?.rsi14, '50.00');
  assert.equal(spotMarketAnalytics(window(mixed))!.points[15]?.rsi14, '53.57');
  assert.equal(spotMarketAnalytics(window(Array.from({ length: 15 }, (_, i) => bar(i, String(20 - i)))))!.points[14]?.rsi14, '0.00');
  assert.equal(spotMarketAnalytics(window(Array.from({ length: 15 }, (_, i) => bar(i, '10'))))!.points[14]?.rsi14, '50.00');
});
test('empty intervals reset moving averages and RSI instead of interpolating', () => {
  const data = window([...Array.from({ length: 15 }, (_, i) => bar(i, '10')), bar(17, '12'), bar(18, '12')]);
  const points = spotMarketAnalytics(data)!.points;
  assert.equal(points[14]?.rsi14, '50.00');
  for (const point of points.slice(15)) {
    assert.equal(point.sma7, null);
    assert.equal(point.sma14, null);
    assert.equal(point.rsi14, null);
  }
});
test('RSI and averages distinguish changes below floating-point resolution', () => {
  const data = window(Array.from({ length: 15 }, (_, i) => bar(i, '9007199254740993.' + String(i + 1).padStart(8, '0'))));
  const points = spotMarketAnalytics(data)!.points;
  assert.equal(points[6]?.sma7, '9007199254740993.00000004');
  assert.equal(points[14]?.rsi14, '100.00');
});
