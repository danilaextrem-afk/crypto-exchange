/**
 * Runs the mobile app's real integration layer (mobile/src/api/client.ts, marketStream.ts,
 * marketData.ts, config.ts and mobile/src/trading/format.ts) against the real backend. Those files use only
 * fetch / WebSocket and type-only imports, so Node runs them unchanged.
 * Skipped automatically when the backend is used standalone (no ../mobile folder).
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { ManualClock } from '../src/common/clock.ts';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import { FakeCoinGeckoServer } from '../src/dev/fake-coingecko-server.ts';
import { startStack, waitFor, waitLive } from './e2e-support.ts';
import type { Stack } from './e2e-support.ts';

const MOBILE = new URL('../../mobile/src/', import.meta.url);
const present = existsSync(new URL('api/client.ts', MOBILE));

type ClientModule = typeof import('../../mobile/src/api/client.ts');
type StreamModule = typeof import('../../mobile/src/api/marketStream.ts');
type ConfigModule = typeof import('../../mobile/src/api/config.ts');
type FormatModule = typeof import('../../mobile/src/trading/format.ts');
type MarketDataModule = typeof import('../../mobile/src/api/marketData.ts');

let client: ClientModule;
let streams: StreamModule;
let cfg: ConfigModule;
let format: FormatModule;
let marketData: MarketDataModule;
let bybit: FakeBybitServer;
let coingecko: FakeCoinGeckoServer;
let stack: Stack;
let bybitUrl: string;
let coingeckoUrl: string;

describe('Mobile integration layer (mobile/src/api, mobile/src/trading/format)', { skip: present ? false : 'mobile folder not present' }, () => {
  before(async () => {
    client = await import(new URL('api/client.ts', MOBILE).href);
    streams = await import(new URL('api/marketStream.ts', MOBILE).href);
    cfg = await import(new URL('api/config.ts', MOBILE).href);
    format = await import(new URL('trading/format.ts', MOBILE).href);
    marketData = await import(new URL('api/marketData.ts', MOBILE).href);
    bybit = new FakeBybitServer({ deltaIntervalMs: 50 });
    coingecko = new FakeCoinGeckoServer();
    bybitUrl = await bybit.start();
    coingeckoUrl = await coingecko.start();
    stack = await startStack(bybitUrl, { COINGECKO_BASE_URL: coingeckoUrl });
    await waitLive(stack);
  });

  after(async () => {
    await stack.app.stop();
    await bybit.stop();
    await coingecko.stop();
  });

  const newApi = (onSessionExpired?: () => void) =>
    new client.VeltrixApi({ baseUrl: stack.base, tokens: client.createMemoryTokenStore(), clientName: 'test', ...(onSessionExpired ? { onSessionExpired } : {}) });

  it('derives HTTP, WebSocket and market-data addresses from one setting', () => {
    assert.deepEqual(cfg.parseBackendUrl(' https://api.example.com/ '), {
      apiUrl: 'https://api.example.com',
      wsUrl: 'wss://api.example.com/ws',
      marketDataUrl: 'https://api.example.com/v1/cg',
    });
    assert.equal(cfg.parseBackendUrl('http://192.168.1.10:8080')?.wsUrl, 'ws://192.168.1.10:8080/ws');
    assert.equal(cfg.parseBackendUrl(''), null);
    assert.equal(cfg.parseBackendUrl('ftp://x'), null);
    assert.equal(cfg.parseBackendUrl('javascript:alert(1)'), null);
  });

  it('full user path: register, trade, history, portfolio, notifications, alerts, sign out', async () => {
    const api = newApi();
    const email = `mobile.${Date.now()}@example.com`;
    const auth = await api.register(email, 'mobile-pass-1', 'Mobile');
    assert.equal(auth.user.email, email);
    assert.equal(await api.hasSession(), true);
    assert.equal((await api.me()).settings.confirmOrders, true);
    const config = await api.config();
    assert.equal(config.defaultSymbol, 'BTCUSDT');
    const placed = await api.placeOrder({ clientOrderId: client.newClientOrderId(), symbol: 'BTCUSDT', side: 'BUY', quantity: '0.01' });
    assert.equal(placed.order.status, 'FILLED');
    assert.equal(placed.order.mode, 'DEMO');
    assert.equal((await api.orders({ limit: 5 })).items.length, 1);
    assert.equal((await api.ledger()).items[0]?.kind, 'FEE');
    const portfolio = await api.portfolio();
    assert.equal(portfolio.positions[0]?.asset, 'BTC');
    const notes = await api.notifications({ unreadOnly: true });
    assert.equal(notes.unreadCount, 2);
    assert.equal((await api.markRead('all')).unreadCount, 0);
    const alert = await api.createAlert({ coinId: 'bitcoin', symbol: 'btc', name: 'Bitcoin', condition: 'above', targetPrice: '100000' });
    assert.equal((await api.updateAlert(alert.id, { enabled: false })).enabled, false);
    await api.deleteAlert(alert.id);
    assert.equal((await api.alerts()).alerts.length, 0);
    assert.equal((await api.articles('пароль'))[0]?.id, 'account-security');
    assert.equal((await api.aiStatus()).assistant.available, false);
    await api.logout();
    assert.equal(await api.hasSession(), false);
    await assert.rejects(api.me(), (e: unknown) => e instanceof client.ApiError && e.code === 'UNAUTHORIZED');
  });

  it('an order retried with the same clientOrderId after a lost answer executes once', async () => {
    const api = newApi();
    await api.register(`retry.${Date.now()}@example.com`, 'mobile-pass-1');
    const id = client.newClientOrderId();
    const first = await api.placeOrder({ clientOrderId: id, side: 'BUY', quantity: '0.01' });
    const again = await api.placeOrder({ clientOrderId: id, side: 'BUY', quantity: '0.01' });
    assert.equal(again.replayed, true);
    assert.equal(again.order.orderId, first.order.orderId);
  });

  it('a revoked session signs the app out (token cleared, callback called); wrong passwords do not', async () => {
    let expired = 0;
    const phone = newApi(() => {
      expired += 1;
    });
    const email = `revoke.${Date.now()}@example.com`;
    await phone.register(email, 'mobile-pass-1');
    await assert.rejects(phone.changePassword('wrong-pass-1', 'other-pass-2'), (e: unknown) => e instanceof client.ApiError && e.code === 'INVALID_CREDENTIALS');
    assert.equal(expired, 0, 'INVALID_CREDENTIALS is not a session problem');
    const laptop = newApi();
    await laptop.login(email, 'mobile-pass-1');
    await laptop.logoutAll();
    await assert.rejects(phone.account(), (e: unknown) => e instanceof client.ApiError && e.code === 'UNAUTHORIZED');
    assert.equal(expired, 1);
    assert.equal(await phone.hasSession(), false);
  });

  it('maps transport failures to clear, retryable errors', async () => {
    const port = await new Promise<number>((resolve) => {
      const server = createServer();
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        server.close(() => resolve(typeof address === 'object' && address !== null ? address.port : 0));
      });
    });
    const offline = new client.VeltrixApi({ baseUrl: `http://127.0.0.1:${port}`, tokens: client.createMemoryTokenStore('vxs_x') });
    await assert.rejects(offline.config(), (e: unknown) => e instanceof client.ApiError && e.code === 'NETWORK' && e.isOffline);
    const unconfigured = new client.VeltrixApi({ baseUrl: null, tokens: client.createMemoryTokenStore() });
    await assert.rejects(unconfigured.config(), (e: unknown) => e instanceof client.ApiError && e.code === 'NOT_CONFIGURED');
    assert.match(client.describeError(new client.ApiError('NETWORK', 'x', 0)), /Нет связи/);
    const api = newApi();
    await api.register(`val.${Date.now()}@example.com`, 'mobile-pass-1');
    await assert.rejects(api.placeOrder({ clientOrderId: client.newClientOrderId(), side: 'BUY', quantity: '0.0000001' }), (e: unknown) => e instanceof client.ApiError && e.code === 'INVALID_QUANTITY' && e.status === 400);
  });

  it('streams live quotes per pair, reports staleness and recovers after reconnects', async () => {
    const stream = new streams.MarketStream({ url: stack.wsUrl, reconnectBaseMs: 100, reconnectMaxMs: 300, quoteTimeoutMs: 2_000, idleCloseMs: 100 });
    const states: Array<{ status: string; reason: string | null; bid: string | undefined }> = [];
    const stop = stream.watchQuote('BTCUSDT', (state) => states.push({ status: state.status, reason: state.reason, bid: state.quote?.bid }));
    try {
      await waitFor(() => states.some((s) => s.status === 'live' && s.bid === '59940'), 3_000, 'live quote');
      bybit.pauseDeltas();
      await waitFor(() => states.some((s) => s.status === 'unavailable' && s.reason === 'STALE'), 3_000, 'stale notice');
      const mark = states.length;
      bybit.resumeDeltas();
      await waitFor(() => states.slice(mark).some((s) => s.status === 'live'), 3_000, 'recovered');
      // The app's own connection to the backend drops (server restart): reconnect and re-subscribe.
      const beforeDrop = states.length;
      stack.app.wsApi.stop();
      await waitFor(() => states.slice(beforeDrop).some((s) => s.status === 'reconnecting'), 3_000, 'reconnecting');
      stack.app.wsApi.start();
      await waitFor(() => states.slice(beforeDrop).some((s) => s.status === 'live'), 5_000, 'live again after reconnect (re-subscribed)');
    } finally {
      stop();
      stream.close();
    }
  });

  it('streams the order book at the requested depth', async () => {
    const stream = new streams.MarketStream({ url: stack.wsUrl, idleCloseMs: 50 });
    let depth = 0;
    const stop = stream.watchBook('BTCUSDT', 5, (state) => {
      if (state.book !== null) depth = state.book.quote.bids.length;
    });
    try {
      await waitFor(() => depth === 5, 3_000, 'book');
    } finally {
      stop();
      stream.close();
    }
  });

  it('knows when market data on screen is a saved copy (CoinGecko down) and when it is fresh again', async () => {
    let now = 1_000_000;
    marketData.resetMarketDataFreshness(() => now);
    const headers = (values: Record<string, string>) => ({ get: (name: string) => values[name] ?? null });
    marketData.noteMarketDataResponse('https://x/v1/cg/global', headers({}));
    assert.equal(marketData.getMarketDataFreshness().stale, false, 'answers without the gateway header are ignored');
    let changes = 0;
    const stop = marketData.subscribeMarketDataFreshness(() => {
      changes += 1;
    });
    marketData.noteMarketDataResponse('https://x/v1/cg/coins/markets?page=1', headers({ 'x-veltrix-cache': 'stale', 'x-veltrix-fetched-at': '900000' }));
    marketData.noteMarketDataResponse('https://x/v1/cg/global', headers({ 'x-veltrix-cache': 'hit', 'x-veltrix-fetched-at': '990000' }));
    assert.deepEqual(marketData.getMarketDataFreshness(), { stale: true, dataTime: 900_000 }, 'one stale endpoint is enough');
    marketData.noteMarketDataResponse('https://x/v1/cg/coins/markets?page=2', headers({ 'x-veltrix-cache': 'miss', 'x-veltrix-fetched-at': '1000000' }));
    assert.deepEqual(marketData.getMarketDataFreshness(), { stale: false, dataTime: null }, 'a fresh answer for the same endpoint clears it');
    marketData.noteMarketDataResponse('https://x/v1/cg/search', headers({ 'x-veltrix-cache': 'stale', 'x-veltrix-fetched-at': '950000' }));
    now += 11 * 60_000;
    marketData.noteMarketDataResponse('https://x/v1/cg/global', headers({ 'x-veltrix-cache': 'hit', 'x-veltrix-fetched-at': String(now) }));
    assert.equal(marketData.getMarketDataFreshness().stale, false, 'an endpoint nobody asked for in 10 minutes is forgotten');
    assert.equal(changes, 4);
    stop();

    // The real gateway: a fresh answer, then CoinGecko goes down and the saved copy is marked stale.
    marketData.resetMarketDataFreshness();
    const clock = new ManualClock(Date.now());
    const gatewayOnly = await startStack(bybitUrl, { COINGECKO_BASE_URL: coingeckoUrl }, undefined, { clock });
    const url = `${gatewayOnly.base}/v1/cg/simple/price?ids=bitcoin&vs_currencies=usd`;
    try {
      assert.equal((await marketData.marketFetch(url)).status, 200);
      assert.equal(marketData.getMarketDataFreshness().stale, false);
      const savedAt = clock.now();
      coingecko.mode = 'offline';
      clock.advance(60_000); // past the 20 s cache of simple/price
      const copy = await marketData.marketFetch(url);
      assert.equal(copy.status, 200);
      assert.equal(copy.headers.get('x-veltrix-cache'), 'stale');
      assert.deepEqual(marketData.getMarketDataFreshness(), { stale: true, dataTime: savedAt });
      coingecko.mode = 'ok';
      clock.advance(60_000);
      assert.equal((await marketData.marketFetch(url)).headers.get('x-veltrix-cache'), 'miss');
      assert.equal(marketData.getMarketDataFreshness().stale, false, 'fresh again');
    } finally {
      coingecko.mode = 'ok';
      await gatewayOnly.app.stop();
      marketData.resetMarketDataFreshness();
    }
  });

  it('formats decimal strings without floating point (house style «60 060,51») and validates quantities per pair', () => {
    const plain = (text: string) => text.replace(/\s/gu, ' ');
    assert.equal(plain(format.formatDecimal('60060.51')), '60 060,51', 'grouped with a no-break space, comma before the fraction');
    assert.ok(format.formatDecimal('60060.51').includes('\u00A0'), 'the group separator does not break lines');
    assert.equal(format.formatDecimal('-18.057051', 2, 2), '−18,05', 'rounded down, never up');
    assert.equal(format.formatSigned('18.057051'), '+18,05');
    assert.equal(format.formatSigned('-0.5'), '−0,50');
    assert.equal(format.formatSigned('0'), '0,00');
    assert.equal(plain(format.formatSignedPercent('-0.3')), '−0,30 %');
    assert.equal(plain(format.formatPercentString('0.1')), '0,1 %');
    assert.equal(format.signOf('-0.0001'), -1);
    assert.equal(format.signOf('0.000'), 0);
    assert.equal(format.formatDecimal('1e5'), '—', 'not a decimal string');
    assert.deepEqual(format.checkQuantityInput('0,5', '0.001', '0.01', 'SOL'), { ok: true, quantity: '0.5' }, 'typed with a comma, sent with a point');
    assert.deepEqual(format.checkQuantityInput('0.50', '0.001', '0.01', 'SOL'), { ok: true, quantity: '0.5' });
    assert.deepEqual(format.checkQuantityInput('0.0001', '0.001', '0.01', 'SOL'), { ok: false, message: 'Не больше 3 знаков после запятой' });
    assert.deepEqual(format.checkQuantityInput('0.005', '0.001', '0.01', 'SOL'), { ok: false, message: 'Минимум 0,01 SOL' });
    assert.deepEqual(format.checkQuantityInput('1.5', '1', '1', 'XRP'), { ok: false, message: 'Только целое количество' });
    assert.deepEqual(format.checkQuantityInput('1..5', '0.001', '0.01', 'SOL'), { ok: false, message: 'Только цифры и одна запятая, например 0,001' });
    assert.equal(format.decimalDifference('60060.51', '59940'), '120.51', 'exact spread, no floating point');
    assert.equal(format.decimalDifference('0.1', '0.25'), '-0.15');
    assert.equal(format.decimalDifference('5', '5'), '0');
    assert.equal(format.decimalDifference('x', '1'), null);
    assert.equal(format.formatAge(1_500), '1 с назад');
  });
});
