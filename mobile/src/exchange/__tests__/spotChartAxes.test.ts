import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spotChartPriceAxis, spotChartTimeAxis } from '../spotChartAxes';

const precision = '9007199254740993.0000000';

test('price ticks retain exact large prices and fractional midpoints', () => {
  const low = precision + '1';
  const high = precision + '2';
  const axis = spotChartPriceAxis([high, low, high], 120);
  assert.deepEqual(axis.ticks, [
    { position: 0, label: high },
    { position: 60, label: precision + '15' },
    { position: 120, label: low },
  ]);
  assert.equal(axis.y(low), 120);
  assert.equal(axis.y(high), 0);
});

test('equal prices draw one centered tick', () => {
  const axis = spotChartPriceAxis(['2100.01', '2100.010'], 120);
  assert.deepEqual(axis.ticks, [{ position: 60, label: '2100.010' }]);
  assert.equal(axis.y('2100.01'), 60);
});

test('time scale follows UTC slot boundaries even across gaps and clipped windows', () => {
  const hour = 3_600_000;
  assert.deepEqual(spotChartTimeAxis({ from: 6 * hour, until: 30 * hour, interval: '1h', candles: [] }), {
    start: 6 * hour, middle: 18 * hour, end: 30 * hour,
  });
  assert.deepEqual(spotChartTimeAxis({ from: 0, until: 6 * hour, interval: '1h', candles: [] }), {
    start: null, middle: null, end: 6 * hour,
  });
});
