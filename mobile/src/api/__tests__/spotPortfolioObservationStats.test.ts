import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { parseSpotPortfolioHistory, portfolioObservationStats, spotPortfolioHistoryChart } from '../spotPortfolioHistory.ts';
import type { PortfolioHistoryWindow } from '../spotPortfolioHistory.ts';

const DAY = 86_400_000;
const today = 20000;
function stats(entries: Array<[number, string, number?]>, window: PortfolioHistoryWindow = 7) {
  const history = parseSpotPortfolioHistory({ quoteAsset: 'USDT', serverTime: today * DAY + 1000,
    items: entries.map(([offset, subtotal, unpriced = 0]) => ({ day: today + offset,
      capturedAt: (today + offset) * DAY + 123, subtotal, unpriced })) });
  assert.ok(history);
  return portfolioObservationStats(spotPortfolioHistoryChart(history, window));
}

test('observed extrema and decline skip incomplete values and preserve missing calendar positions', () => {
  const result = stats([[-6, '100'], [-5, '90000', 1], [-3, '70'], [-2, '120'], [0, '90']]);
  assert.equal(result.high?.subtotal, '120');
  assert.equal(result.low?.subtotal, '70');
  assert.equal(result.complete, 4);
  assert.equal(result.partial, 1);
  assert.equal(result.missing, 2);
  assert.deepEqual(result.maxDrawdown, { from: (today - 6) * DAY + 123, to: (today - 3) * DAY + 123,
    direction: 'down', absolute: '-30', percent: '-30.00', belowDisplayPercent: false });
});

test('a minimum that precedes the maximum is not a drawdown', () => {
  const result = stats([[-3, '10'], [-2, '100'], [0, '80']]);
  assert.equal(result.low?.subtotal, '10');
  assert.equal(result.maxDrawdown?.percent, '-20.00');
  assert.equal(result.maxDrawdown?.from, (today - 2) * DAY + 123);
});

test('maximum percentage decline is not necessarily the largest monetary decline', () => {
  const result = stats([[-6, '100'], [-5, '50'], [-4, '1000'], [-3, '600']]);
  assert.equal(result.maxDrawdown?.absolute, '-50');
  assert.equal(result.maxDrawdown?.percent, '-50.00');
});

test('exact fractional comparison resolves different declines with the same rounded percentage', () => {
  const result = stats([[-6, '1000000'], [-5, '899999'], [-4, '2000000'], [-3, '1799995']]);
  assert.equal(result.maxDrawdown?.percent, '-10.00');
  assert.equal(result.maxDrawdown?.absolute, '-200005');
  assert.equal(result.maxDrawdown?.from, (today - 4) * DAY + 123);
});

test('no drawdown is observed in flat or rising positive history, but zero-only history cannot establish a ratio', () => {
  for (const entries of [
    [[-2, '100'], [-1, '100'], [0, '125']],
    [[-1, '100'], [0, '100']],
  ] as Array<Array<[number, string]>>) {
    const result = stats(entries);
    assert.equal(result.drawdownComparable, true);
    assert.equal(result.maxDrawdown, null);
  }
  for (const entries of [
    [[-1, '0'], [0, '0.00']], [[-1, '0'], [0, '100']], [[0, '100']], [],
  ] as Array<Array<[number, string]>>) {
    const result = stats(entries);
    assert.equal(result.drawdownComparable, false);
    assert.equal(result.maxDrawdown, null);
  }
  assert.equal(stats([[-1, '100'], [0, '0']]).maxDrawdown?.percent, '-100.00');
});

test('extrema, comparison eligibility and ties are restricted to the selected window', () => {
  const entries: Array<[number, string]> = [[-8, '1000'], [-5, '20'], [-4, '20.00'], [-3, '10'], [-2, '10.0'], [0, '20']];
  const week = stats(entries, 7);
  assert.equal(week.high?.day, today - 5);
  assert.equal(week.low?.day, today - 3);
  assert.equal(week.maxDrawdown?.to, (today - 3) * DAY + 123);
  assert.equal(week.maxDrawdown?.percent, '-50.00');
  assert.equal(stats(entries, 30).maxDrawdown?.percent, '-99.00');
});

test('partial-only history has no extrema and enormous precise balances retain minute declines', () => {
  const absent = stats([[-1, '150', 1], [0, '80', 2]]);
  assert.equal(absent.high, null);
  assert.equal(absent.low, null);
  assert.equal(absent.drawdownComparable, false);
  assert.equal(absent.missing, 5);
  const result = stats([[-1, '9007199254740993.0000000000002'], [0, '9007199254740993.0000000000001']]);
  assert.equal(result.maxDrawdown?.absolute, '-0.0000000000001');
  assert.equal(result.maxDrawdown?.belowDisplayPercent, true);
});
