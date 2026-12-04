import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { parseSpotPortfolioHistory, spotPortfolioHistoryChart } from '../spotPortfolioHistory';
import { ApiError, VeltrixApi, createMemoryTokenStore, WEB_COOKIE_SESSION } from '../client';

const DAY = 86_400_000;
const day = 20000;
const now = day * DAY + 500;
const wire = { quoteAsset: 'USDT', serverTime: now, items: [
  { day: day - 8, capturedAt: (day - 8) * DAY, subtotal: '9007199254740993.01', unpriced: 0 },
  { day: day - 2, capturedAt: (day - 2) * DAY, subtotal: '20', unpriced: 0 },
  { day: day - 1, capturedAt: (day - 1) * DAY, subtotal: '999999999999999999999', unpriced: 1 },
  { day, capturedAt: now, subtotal: '40', unpriced: 0 },
] };
const success = (data: unknown) => Response.json({ ok: true, data });

test('daily history only compares complete saved observations, filters windows and never fabricates missing days', () => {
  const history = parseSpotPortfolioHistory(wire)!;
  const week = spotPortfolioHistoryChart(history, 7);
  assert.equal(week.recorded, 3);
  assert.equal(week.complete, 2);
  assert.deepEqual(week.items.map(row => row.basisPoints), [5000, null, 10000]);
  const month = spotPortfolioHistoryChart(history, 30);
  assert.equal(month.recorded, 4);
  assert.equal(month.items[0]?.subtotal, '9007199254740993.01');
  assert.equal(month.items[0]?.basisPoints, 10000);
  assert.equal(month.items[2]?.basisPoints, null);
  assert.equal(spotPortfolioHistoryChart({ ...history, items: [] }, 90).recorded, 0);
});

test('period change and individual changes use only complete observations inside the chosen window', () => {
  const history = parseSpotPortfolioHistory(wire)!;
  const week = spotPortfolioHistoryChart(history, 7);
  const expected = { from: (day - 2) * DAY, to: now, direction: 'up', absolute: '+20',
    percent: '+100.00', belowDisplayPercent: false };
  assert.deepEqual(week.change, expected);
  assert.deepEqual(week.items.map(row => row.changeFromPrevious), [null, null, expected]);
  const month = spotPortfolioHistoryChart(history, 30);
  assert.equal(month.change?.from, (day - 8) * DAY);
  assert.equal(month.change?.absolute, '-9007199254740953.01');
  const partialLast = spotPortfolioHistoryChart({ ...history, items: history.items.slice(0, 3) }, 30);
  assert.equal(partialLast.change?.to, (day - 2) * DAY);
  assert.equal(partialLast.items[2]?.changeFromPrevious, null);
  assert.equal(spotPortfolioHistoryChart({ ...history, items: history.items.slice(1, 3) }, 7).change, null);
  assert.equal(spotPortfolioHistoryChart({ ...history, items: [] }, 90).change, null);
});

function compareValues(start: string, end: string) {
  const history = parseSpotPortfolioHistory({ ...wire, items: [
    { ...wire.items[1]!, subtotal: start }, { ...wire.items[3]!, subtotal: end },
  ] })!;
  return spotPortfolioHistoryChart(history, 7).change!;
}

test('percentage arithmetic handles signed gains, losses, exact zero and half-up ties', () => {
  for (const [start, end, absolute, percent, direction] of [
    ['200', '250', '+50', '+25.00', 'up'],
    ['200', '150', '-50', '-25.00', 'down'],
    ['8.00', '8.0', '0', '0.00', 'flat'],
    ['20000', '20001', '+1', '+0.01', 'up'],
    ['20000', '19999', '-1', '-0.01', 'down'],
    ['12.345', '0', '-12.345', '-100.00', 'down'],
    ['3', '4', '+1', '+33.33', 'up'],
  ]) {
    const result = compareValues(start!, end!);
    assert.deepEqual([result.absolute, result.percent, result.direction, result.belowDisplayPercent],
      [absolute, percent, direction, false]);
  }
});

test('zero starting value does not fabricate a percentage, even when both values are zero', () => {
  for (const [end, absolute, direction] of [['10.10', '+10.1', 'up'], ['0', '0', 'flat']]) {
    const result = compareValues('0.00', end!);
    assert.deepEqual([result.absolute, result.percent, result.direction, result.belowDisplayPercent],
      [absolute, null, direction, false]);
  }
});

test('very large balances and very small changes retain every decimal digit without negative zero', () => {
  const up = compareValues('9007199254740993.0000000000001', '9007199254740993.0000000000002');
  assert.deepEqual([up.absolute, up.percent, up.direction, up.belowDisplayPercent], ['+0.0000000000001', '0.00', 'up', true]);
  const down = compareValues('9007199254740993.0000000000002', '9007199254740993.0000000000001');
  assert.deepEqual([down.absolute, down.percent, down.direction, down.belowDisplayPercent], ['-0.0000000000001', '0.00', 'down', true]);
  const enormous = compareValues('0.00000000000000000001', '1' + '0'.repeat(100));
  assert.equal(enormous.percent, '+' + '9'.repeat(120) + '00.00');
  assert.equal(enormous.belowDisplayPercent, false);
});

test('history validation rejects future, duplicate, out-of-range or corrupted observations', () => {
  const row = wire.items[3]!;
  for (const items of [
    [row, row], [{ ...row, capturedAt: now + 1 }], [{ ...row, day: day - 90, capturedAt: (day - 90) * DAY }],
    [{ ...row, day: day - 1 }], [{ ...row, subtotal: '1e5' }], [{ ...row, subtotal: '-1' }],
    [{ ...row, unpriced: 9 }], [...wire.items].reverse(),
  ]) assert.equal(parseSpotPortfolioHistory({ ...wire, items }), null);
});

test('private history GET is read-only and capture POST sends no supplied price or account', async () => {
  let calls = 0;
  const api = new VeltrixApi({ baseUrl: 'https://veltrix.example', tokens: createMemoryTokenStore('private'),
    fetchImpl: async (input, init) => {
      assert.equal(new URL(String(input)).pathname, '/v1/exchange/spot/portfolio-history');
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer private');
      assert.equal(init?.method, calls++ === 0 ? 'GET' : 'POST');
      assert.equal(init?.body, init?.method === 'POST' ? '{}' : undefined);
      return success(wire);
    } });
  assert.deepEqual(await api.independentSpotPortfolioHistory(), wire);
  assert.deepEqual(await api.independentSpotPortfolioHistory(undefined, true), wire);
  assert.equal(calls, 2);
});

test('late portfolio history response is discarded on cookie session switch', async () => {
  let start!: () => void; let finish!: (response: Response) => void;
  const began = new Promise<void>(resolve => { start = resolve; });
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  const api = new VeltrixApi({ baseUrl: 'https://veltrix.example', tokens: createMemoryTokenStore(WEB_COOKIE_SESSION),
    fetchImpl: async input => {
      if (String(input).endsWith('/auth/login')) return success({ session: { token: WEB_COOKIE_SESSION } });
      start(); return pending;
    } });
  const old = api.independentSpotPortfolioHistory();
  await began;
  await api.login('other@example.test', 'test-session');
  finish(success(wire));
  await assert.rejects(old, (e) => e instanceof ApiError && e.code === 'NETWORK');
});

test('auto-capture preference is opt-in, strictly validated and authenticated', async () => {
  assert.equal(parseSpotPortfolioHistory({ ...wire, autoCapture: 'true' }), null);
  assert.equal(parseSpotPortfolioHistory(wire)?.autoCapture, undefined);
  assert.equal(parseSpotPortfolioHistory({ ...wire, autoCapture: false })?.autoCapture, false);
  let calls = 0;
  const api = new VeltrixApi({ baseUrl: 'https://veltrix.example', tokens: createMemoryTokenStore('private'),
    fetchImpl: async (input, init) => {
      assert.equal(new URL(String(input)).pathname, '/v1/exchange/spot/portfolio-history/auto');
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer private');
      assert.equal(init?.method, 'PATCH');
      const body = JSON.parse(String(init?.body));
      assert.deepEqual(Object.keys(body), ['enabled']);
      calls++;
      return success({ ...wire, autoCapture: calls === 3 ? false : body.enabled });
    } });
  assert.equal((await api.setIndependentSpotPortfolioAutoCapture(true)).autoCapture, true);
  assert.equal((await api.setIndependentSpotPortfolioAutoCapture(false)).autoCapture, false);
  await assert.rejects(api.setIndependentSpotPortfolioAutoCapture(true), (e) => e instanceof ApiError && e.code === 'BAD_RESPONSE');
});

test('late opt-in result cannot be reused after cookie session changes', async () => {
  let start!: () => void; let finish!: (response: Response) => void;
  const began = new Promise<void>(resolve => { start = resolve; });
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  const api = new VeltrixApi({ baseUrl: 'https://veltrix.example', tokens: createMemoryTokenStore(WEB_COOKIE_SESSION),
    fetchImpl: async input => {
      if (String(input).endsWith('/auth/login')) return success({ session: { token: WEB_COOKIE_SESSION } });
      start(); return pending;
    } });
  const old = api.setIndependentSpotPortfolioAutoCapture(true);
  await began;
  await api.login('other@example.test', 'test-session');
  finish(success({ ...wire, autoCapture: true }));
  await assert.rejects(old, (e) => e instanceof ApiError && e.code === 'NETWORK');
});
