/**
 * Phase 5: exchange candles for the trading terminal. Parser unit tests, the service with a manual
 * clock (cache, shared requests, stale fallback), and the HTTP route against the local Bybit imitation.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { ManualClock } from '../src/common/clock.ts';
import { silentLogger } from '../src/common/logger.ts';
import { OutboundHttp } from '../src/common/outbound-http.ts';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import { CandleService, parseKline } from '../src/market-data/candles.ts';
import type { Stack } from './e2e-support.ts';
import { http, startStack, waitLive } from './e2e-support.ts';

const H = 3_600_000;
const body = (list: unknown[], extra: Record<string, unknown> = {}) => JSON.stringify({ retCode: 0, retMsg: 'OK', result: { symbol: 'BTCUSDT', category: 'spot', list }, ...extra });

describe('Phase 5: kline parser', () => {
  it('reads Bybit rows (newest first) into candles oldest → newest, values unchanged', () => {
    const parsed = parseKline(
      body([
        [String(2 * H), '101', '103', '100.5', '102', '7.5', '0'],
        [String(H), '100', '101.5', '99', '101', '12', '0'],
      ]),
      'BTCUSDT',
      '1h',
    );
    assert.deepEqual(parsed, [
      { openTime: H, open: '100', high: '101.5', low: '99', close: '101', volume: '12' },
      { openTime: 2 * H, open: '101', high: '103', low: '100.5', close: '102', volume: '7.5' },
    ]);
  });

  it('rejects responses that would draw a wrong chart instead of guessing', () => {
    const row = (t: number, o: string, h: string, l: string, c: string) => [String(t), o, h, l, c, '1', '0'];
    assert.equal(parseKline('<html>', 'BTCUSDT', '1h'), 'response is not JSON');
    assert.equal(parseKline(JSON.stringify({ retCode: 10001, result: {} }), 'BTCUSDT', '1h'), 'retCode 10001');
    assert.equal(parseKline(body([]).replace('BTCUSDT', 'ETHUSDT'), 'BTCUSDT', '1h'), 'symbol mismatch');
    assert.equal(parseKline(body([row(H, '100', '99', '98', '100')]), 'BTCUSDT', '1h'), 'high/low inconsistent');
    assert.equal(parseKline(body([row(H, '100', '101', '102', '100')]), 'BTCUSDT', '1h'), 'high/low inconsistent');
    assert.equal(parseKline(body([row(H, '0', '1', '0', '1')]), 'BTCUSDT', '1h'), 'non-positive price');
    assert.equal(parseKline(body([row(H, 'abc', '1', '1', '1')]), 'BTCUSDT', '1h'), 'malformed price');
    assert.equal(parseKline(body([row(H, '1', '1', '1', '1'), row(H, '1', '1', '1', '1')]), 'BTCUSDT', '1h'), 'duplicate start time');
    assert.equal(parseKline(body([row(H, '1', '1', '1', '1'), row(H + 60_000, '1', '1', '1', '1')]), 'BTCUSDT', '1h'), 'start times off the interval grid');
    assert.equal(parseKline(body([['x']]), 'BTCUSDT', '1h'), 'malformed row');
  });
});

describe('Phase 5: candle service', () => {
  let fake: FakeBybitServer;
  before(async () => {
    fake = new FakeBybitServer({ deltaIntervalMs: 1_000 });
    await fake.start();
  });
  after(async () => {
    await fake.stop();
  });

  const service = (clock: ManualClock) =>
    new CandleService({
      http: new OutboundHttp({ rules: [{ origin: fake.restUrl, methods: ['GET'], pathPrefixes: ['/v5/market/'] }], timeoutMs: 2_000, maxBytes: 1_000_000 }),
      restUrl: fake.restUrl,
      clock,
      logger: silentLogger,
      source: 'simulated',
    });

  it('caches per pair and period, shares concurrent requests, refreshes after the cache time', async () => {
    const clock = new ManualClock(1_000_000);
    const candles = service(clock);
    const before = fake.klineRequests;
    const [a, b] = await Promise.all([candles.get('BTCUSDT', '1h'), candles.get('BTCUSDT', '1h')]);
    assert.equal(fake.klineRequests - before, 1, 'two callers, one upstream request');
    assert.equal(a.candles.length, 200);
    assert.deepEqual(a, b);
    assert.equal(a.stale, false);
    assert.equal(a.priceBasis, 'exchange');
    assert.equal(a.candles.at(-1)?.close, '60000.00', 'the imitation ends at its current price');
    await candles.get('BTCUSDT', '1h');
    assert.equal(fake.klineRequests - before, 1, 'served from cache');
    await candles.get('BTCUSDT', '15m');
    assert.equal(fake.klineRequests - before, 2, 'another period is another request');
    clock.advance(31_000);
    await candles.get('BTCUSDT', '1h');
    assert.equal(fake.klineRequests - before, 3, 'refreshed after 30 s');
  });

  it('source failure: last good copy marked stale for up to 30 min, then a clear 503', async () => {
    const clock = new ManualClock(5_000_000);
    const candles = service(clock);
    const good = await candles.get('BTCUSDT', '4h');
    fake.setKlineFailing(true);
    try {
      clock.advance(61_000);
      const stale = await candles.get('BTCUSDT', '4h');
      assert.equal(stale.stale, true);
      assert.equal(stale.fetchedAt, good.fetchedAt, 'the copy keeps its real time');
      assert.deepEqual(stale.candles, good.candles);
      clock.advance(30 * 60_000);
      await assert.rejects(candles.get('BTCUSDT', '4h'), (error: { code?: string; httpStatus?: number }) => error.code === 'MARKET_DATA_UNAVAILABLE' && error.httpStatus === 503);
      await assert.rejects(candles.get('BTCUSDT', '1d'), (error: { code?: string }) => error.code === 'MARKET_DATA_UNAVAILABLE', 'no copy at all');
    } finally {
      fake.setKlineFailing(false);
    }
  });
});

describe('Phase 5: GET /v1/market/candles', () => {
  let fake: FakeBybitServer;
  let stack: Stack;
  before(async () => {
    fake = new FakeBybitServer({ deltaIntervalMs: 50 });
    const feed = await fake.start();
    stack = await startStack(feed, { BYBIT_REST_URL: fake.restUrl, MARKET_DATA_MODE: 'simulated' });
    await waitLive(stack);
  });
  after(async () => {
    await stack.app.stop();
    await fake.stop();
  });

  it('public, labelled with source and price basis, default period 1h', async () => {
    const res = await http(stack, '/v1/market/candles?symbol=BTCUSDT');
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    const data = res.body.data;
    assert.equal(data.symbol, 'BTCUSDT');
    assert.equal(data.interval, '1h');
    assert.equal(data.source, 'simulated');
    assert.equal(data.priceBasis, 'exchange');
    assert.equal(data.candles.length, 200);
    const times = data.candles.map((c: { openTime: number }) => c.openTime);
    assert.deepEqual(times, [...times].sort((x: number, y: number) => x - y));
    assert.equal(times[1] - times[0], H);
  });

  it('validates pair and period', async () => {
    assert.equal((await http(stack, '/v1/market/candles?symbol=BTCUSDT&interval=2m')).status, 400);
    assert.equal((await http(stack, '/v1/market/candles?symbol=DOGEUSDT')).body.error.code, 'UNKNOWN_SYMBOL');
    assert.equal((await http(stack, '/v1/market/candles?symbol=BTCUSDT&interval=1d')).body.data.interval, '1d');
  });
});
