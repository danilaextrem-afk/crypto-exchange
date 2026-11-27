/**
 * Phase 11: market intelligence (volatility, range, 1 h move, anomalies — from candles and the 24 h
 * ticker, nothing estimated), «sharp move» notifications, and «change by N %» price alerts.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { ManualClock } from '../src/common/clock.ts';
import { silentLogger } from '../src/common/logger.ts';
import type { MarketCandle, MarketIntelligence } from '../src/contracts/api-types.ts';
import { openDatabase } from '../src/db/database.ts';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import { FakeCoinGeckoServer } from '../src/dev/fake-coingecko-server.ts';
import { dailyVolatilityPercent, hourlyReturns, pairIntelligence } from '../src/market-data/intelligence.ts';
import { MarketMoveWatcher, sharpMoves } from '../src/market-data/market-move-watcher.ts';
import { NotificationsService } from '../src/notifications/notifications-service.ts';
import type { Stack } from './e2e-support.ts';
import { http, jsonPost, register, startStack, waitLive } from './e2e-support.ts';

/** Hourly candles from closes; the last one is the open (current) hour. */
function candles(closes: number[], volumes?: number[]): MarketCandle[] {
  return closes.map((close, i) => ({ openTime: i * 3_600_000, open: String(closes[i - 1] ?? close), high: String(close * 1.001), low: String(close * 0.999), close: String(close), volume: String(volumes?.[i] ?? 10), turnover: '0' }) as MarketCandle);
}
const ticker = (last: string) => ({ lastPrice: last, changePercent24h: '1.00', high24h: '110', low24h: '90', volume24h: '1000', turnover24h: '100000', fetchedAt: 5 });

describe('Phase 11: market intelligence (pure)', () => {
  it('volatility is σ of hourly log returns × √24; a flat market has 0', () => {
    const flat = candles(Array.from({ length: 30 }, () => 100));
    assert.equal(dailyVolatilityPercent(hourlyReturns(flat), 24), 0);
    // alternating ±1 %: σ of log returns ≈ 0.01005 → × √24 × 100 ≈ 4.92 %
    const zig = candles(Array.from({ length: 30 }, (_, i) => (i % 2 === 0 ? 100 : 101)));
    const v = dailyVolatilityPercent(hourlyReturns(zig), 24)!;
    assert.ok(Math.abs(v - 4.9) < 0.1, String(v));
  });

  it('range position, 1 h move, a 3σ move and a volume spike are detected; missing data stays null', () => {
    const closes = Array.from({ length: 60 }, (_, i) => 100 + (i % 2 === 0 ? 0.1 : -0.1));
    closes.push(108, 108.5); // the last closed hour jumps ~8 %, then the open hour
    const vols = Array.from({ length: 62 }, () => 10);
    vols[60] = 55;
    const p = pairIntelligence({ symbol: 'BTCUSDT', candles: candles(closes, vols), candlesFetchedAt: 7, ticker: ticker('108.5'), stale: false });
    assert.equal(p.rangePosition24hPercent, '92.5');
    assert.equal(p.move1hPercent, '0.46');
    assert.ok(Number(p.moveZScore) > 3);
    assert.deepEqual(p.anomalies.map((a) => [a.kind, a.direction]), [['price_move', 'up'], ['volume_spike', null]]);
    assert.equal(p.volumeRatio, '5.5');
    const empty = pairIntelligence({ symbol: 'ETHUSDT', candles: null, candlesFetchedAt: null, ticker: null, stale: false });
    assert.deepEqual([empty.lastPrice, empty.volatility24hPercent, empty.moveZScore, empty.anomalies.length, empty.candles], [null, null, null, 0, 0]);
  });
});

describe('Phase 11: sharp move notifications', () => {
  it('only opted-in users, once per pair and direction within the cool-down; stale data never notifies', async () => {
    const db = openDatabase(':memory:');
    const clock = new ManualClock();
    for (const [id, on] of [['u-on', true], ['u-off', false]] as const) {
      db.run("INSERT INTO users (id, email, display_name, password_hash, created_at, updated_at, password_changed_at) VALUES (?, ?, 'T', 'x', 0, 0, 0)", id, `${id}@example.com`);
      db.run('INSERT INTO user_settings (user_id, data, updated_at) VALUES (?, ?, 0)', id, JSON.stringify({ notifyMarketMoves: on }));
    }
    const notifications = new NotificationsService({ db, clock });
    let snapshot: MarketIntelligence = { source: 'simulated', priceBasis: 'exchange', generatedAt: 0, pairs: [{ ...pairIntelligence({ symbol: 'BTCUSDT', candles: null, candlesFetchedAt: null, ticker: null, stale: false }), move1hPercent: '-4.20', lastPrice: '57000' }] };
    const watcher = new MarketMoveWatcher({ db, notifications, clock, logger: silentLogger, load: async () => snapshot });
    assert.equal(await watcher.runOnce(), 1);
    const list = notifications.list('u-on', { limit: 10, before: null, unreadOnly: false }).items;
    assert.equal(list[0]?.title, 'Резкое движение: BTCUSDT ▼');
    assert.match(list[0]?.body ?? '', /-4\.20% за последний час.*не прогноз/);
    assert.equal(notifications.list('u-off', { limit: 10, before: null, unreadOnly: false }).items.length, 0);
    assert.equal(await watcher.runOnce(), 0, 'cool-down');
    clock.advance(2 * 60 * 60_000);
    assert.equal(await watcher.runOnce(), 1, 'after the cool-down');
    snapshot = { ...snapshot, pairs: [{ ...snapshot.pairs[0]!, move1hPercent: '9.00', stale: true }] };
    clock.advance(3 * 60 * 60_000);
    assert.equal(await watcher.runOnce(), 0, 'stale data');
    assert.deepEqual(sharpMoves([{ ...snapshot.pairs[0]!, stale: false, move1hPercent: '1.00' }]), [], 'a 1 % hour is not sharp');
  });
});

let bybit: FakeBybitServer;
let coingecko: FakeCoinGeckoServer;
let stack: Stack;

before(async () => {
  bybit = new FakeBybitServer({ deltaIntervalMs: 50 });
  coingecko = new FakeCoinGeckoServer();
  const cg = await coingecko.start();
  const feed = await bybit.start();
  stack = await startStack(feed, { COINGECKO_BASE_URL: cg, BYBIT_REST_URL: bybit.restUrl });
  await waitLive(stack);
});

after(async () => {
  await stack.app.stop();
  await bybit.stop();
  await coingecko.stop();
});

describe('Phase 11: market intelligence and percent alerts over HTTP', () => {
  it('GET /v1/market/intelligence: every pair, figures from candles and ticker, with fetch times', async () => {
    const res = await http(stack, '/v1/market/intelligence');
    assert.equal(res.status, 200);
    const btc = res.body.data.pairs.find((p: { symbol: string }) => p.symbol === 'BTCUSDT');
    assert.equal(res.body.data.priceBasis, 'exchange');
    assert.ok(btc.candles > 24, `candles ${btc.candles}`);
    assert.ok(btc.volatility24hPercent !== null && Number(btc.volatility24hPercent) >= 0);
    assert.ok(btc.tickerFetchedAt > 0 && btc.candlesFetchedAt > 0);
  });

  it('a «+5 %» alert gets its target from the current price; both targetPrice and changePercent → 400; the setting exists', async () => {
    const user = await register(stack);
    const res = await http(stack, '/v1/alerts', jsonPost({ coinId: 'bitcoin', symbol: 'btc', name: 'Bitcoin', condition: 'above', changePercent: '5' }, user.auth));
    assert.equal(res.status, 201);
    const a = res.body.data.alert;
    assert.equal(a.changePercent, '5');
    assert.ok(Number(a.basePrice) > 0);
    assert.equal(Number(a.targetPrice).toFixed(4), (Number(a.basePrice) * 1.05).toFixed(4));
    const down = (await http(stack, '/v1/alerts', jsonPost({ coinId: 'bitcoin', symbol: 'btc', name: 'Bitcoin', condition: 'below', changePercent: '10' }, user.auth))).body.data.alert;
    assert.equal(Number(down.targetPrice).toFixed(4), (Number(down.basePrice) * 0.9).toFixed(4));
    assert.equal((await http(stack, '/v1/alerts', jsonPost({ coinId: 'bitcoin', symbol: 'btc', name: 'B', condition: 'above', changePercent: '5', targetPrice: '1' }, user.auth))).status, 400);
    assert.equal((await http(stack, '/v1/alerts', jsonPost({ coinId: 'bitcoin', symbol: 'btc', name: 'B', condition: 'below', changePercent: '100' }, user.auth))).status, 400);
    assert.equal((await http(stack, '/v1/alerts', jsonPost({ coinId: 'no-such-coin', symbol: 'x', name: 'X', condition: 'above', changePercent: '5' }, user.auth))).status, 503, 'no price, nothing stored');
    const edited = await http(stack, `/v1/alerts/${a.id}`, { method: 'PATCH', headers: { ...user.auth, 'content-type': 'application/json' }, body: JSON.stringify({ targetPrice: '70000' }) });
    assert.equal(edited.body.data.alert.changePercent, null, 'a hand-set target is no longer a percent alert');
    const settings = (await http(stack, '/v1/me/settings', { method: 'PATCH', headers: { ...user.auth, 'content-type': 'application/json' }, body: JSON.stringify({ notifyMarketMoves: true }) })).body.data;
    assert.equal(settings.settings?.notifyMarketMoves ?? settings.notifyMarketMoves, true);
  });
});
