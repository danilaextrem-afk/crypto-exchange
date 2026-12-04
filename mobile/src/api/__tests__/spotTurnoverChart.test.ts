import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { IndependentSpotExecution } from '../independentSpotAccount';
import { spotExecutionActivity, spotTurnoverChart } from '../spotTurnoverChart';

const base: IndependentSpotExecution = {
  id: '9', orderId: '10', symbol: 'BTCUSDT', side: 'BUY', role: 'taker',
  price: '10', quantity: '1', fee: '0', feeAsset: 'BTC', executedAt: Date.parse('2026-12-04T00:00:00Z'),
};
const at = (time: string, overrides: Partial<IndependentSpotExecution> = {}): IndependentSpotExecution =>
  ({ ...base, executedAt: Date.parse(time), ...overrides });

test('UTC days combine buys and sells separately, with exact daily and period totals', () => {
  const activity = spotExecutionActivity({ items: [
    at('2026-12-04T00:00:00Z', { price: '15', quantity: '2' }),
    at('2026-12-04T23:59:59.999Z', { side: 'SELL', price: '20' }),
    at('2026-12-03T23:59:59.999Z', { price: '25' }),
    at('2026-12-01T05:00:00Z', { price: '1000', symbol: 'ETHUSDT' }),
  ], nextCursor: null });
  const chart = spotTurnoverChart(activity, base.symbol, 7)!;
  assert.equal(chart.start, '2026-11-28');
  assert.equal(chart.end, '2026-12-04');
  assert.equal(chart.days.length, 7);
  assert.equal(chart.total, '75');
  assert.equal(chart.buy, '55');
  assert.equal(chart.sell, '20');
  assert.equal(chart.peak, '50');
  assert.equal(chart.count, 3);
  assert.deepEqual(chart.days.at(-1), { date: '2026-12-04', count: 2, buy: '30', sell: '20', total: '50', buyBasisPoints: 6000, sellBasisPoints: 4000 });
  assert.equal(chart.days.at(-2)!.buyBasisPoints, 5000);
  assert.equal(chart.days[0]!.count, 0);
  const eth = spotTurnoverChart(activity, 'ETHUSDT', 7)!;
  assert.equal(eth.end, chart.end);
  assert.equal(eth.total, '1000');
  assert.equal(eth.count, 1);
});

test('range selection shares newest observed UTC anchor, excludes older days without refetching', () => {
  const activity = spotExecutionActivity({ items: [
    at('2026-12-04T12:00:00Z', { symbol: 'ETHUSDT' }),
    at('2026-11-05T10:00:00Z', { price: '1' }),
    at('2026-11-04T23:59:59.999Z', { price: '2' }),
  ], nextCursor: '9' });
  const week = spotTurnoverChart(activity, 'BTCUSDT', 7)!;
  assert.equal(week.count, 0);
  assert.equal(week.peak, '0');
  assert.ok(week.days.every(day => day.buyBasisPoints === 0 && day.sellBasisPoints === 0));
  assert.equal(week.hasEarlier, true);
  const month = spotTurnoverChart(activity, 'BTCUSDT', 30)!;
  assert.equal(month.start, '2026-11-05');
  assert.equal(month.end, '2026-12-04');
  assert.equal(month.days.length, 30);
  assert.equal(month.total, '1');
  assert.equal(month.count, 1);
  assert.equal(month.days[0]!.buyBasisPoints, 10000);
});

test('geometry remains bounded with large exact monetary values and tiny component amounts', () => {
  const activity = spotExecutionActivity({ items: [
    at('2026-12-04T10:00:00Z', { price: '9007199254740993.01' }),
    at('2026-12-04T11:00:00Z', { price: '0.00000001', side: 'SELL' }),
    at('2026-12-03T20:00:00Z', { price: '9007199254740993' }),
  ], nextCursor: null });
  const chart = spotTurnoverChart(activity, base.symbol, 7)!;
  assert.equal(chart.total, '18014398509481986.01000001');
  assert.equal(chart.peak, '9007199254740993.01000001');
  assert.equal(chart.days.at(-1)!.sell, '0.00000001');
  assert.equal(chart.days.at(-1)!.sellBasisPoints, 0);
  assert.equal(chart.days.at(-1)!.buyBasisPoints, 9999);
  assert.ok(chart.days.every(day => day.buyBasisPoints + day.sellBasisPoints <= 10000));
});

test('no invented chart for missing markets or empty history; day zero handled safely', () => {
  const empty = spotExecutionActivity({ items: [], nextCursor: null });
  assert.deepEqual(empty, { latestDay: null, hasEarlier: false, markets: [] });
  assert.equal(spotTurnoverChart(empty, base.symbol, 7), null);
  const activity = spotExecutionActivity({ items: [{ ...base, executedAt: 0 }], nextCursor: null });
  assert.equal(spotTurnoverChart(activity, 'ETHUSDT', 7), null);
  assert.equal(spotTurnoverChart(activity, base.symbol, 30)!.days.length, 1);
  assert.equal(spotTurnoverChart(activity, base.symbol, 30)!.start, '1970-01-01');
});
