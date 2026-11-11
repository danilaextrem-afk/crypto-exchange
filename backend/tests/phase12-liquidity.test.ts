/**
 * Phase 12, price sources: three independent venues next to the execution feed. Everything goes
 * through real sockets: the VeltriX server asks local imitations of OKX, Kraken and Coinbase (their
 * real answer formats) over HTTP, the execution feed is the local Bybit imitation over WebSocket.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { outboundRules } from '../src/app.ts';
import { ManualClock } from '../src/common/clock.ts';
import { silentLogger } from '../src/common/logger.ts';
import { OutboundHttp } from '../src/common/outbound-http.ts';
import { loadConfig } from '../src/config/config.ts';
import type { LiquidityOverview, LiquiditySourceView, LiquidityView } from '../src/contracts/api-types.ts';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import { FakeVenuesServer } from '../src/dev/fake-venues-server.ts';
import { LiquidityAggregator } from '../src/liquidity/aggregator.ts';
import { VENUES } from '../src/liquidity/venues.ts';
import type { Stack } from './e2e-support.ts';
import { http, jsonPost, register, startStack, waitFor, waitLive } from './e2e-support.ts';
import { D } from './helpers.ts';

describe('Phase 12 venues: pair names and answers', () => {
  it('one pair, three names: OKX and Coinbase «BTC-USDT», Kraken «XBTUSDT» (and XDG for DOGE)', () => {
    assert.deepEqual([VENUES.okx.symbol('BTC', 'USDT'), VENUES.kraken.symbol('BTC', 'USDT'), VENUES.coinbase.symbol('BTC', 'USDT')], ['BTC-USDT', 'XBTUSDT', 'BTC-USDT']);
    assert.deepEqual([VENUES.kraken.symbol('ETH', 'USDT'), VENUES.kraken.symbol('DOGE', 'USDT'), VENUES.okx.symbol('SOL', 'USDT')], ['ETHUSDT', 'XDGUSDT', 'SOL-USDT']);
    assert.equal(VENUES.kraken.url('https://api.kraken.com', 'XBTUSDT'), 'https://api.kraken.com/0/public/Ticker?pair=XBTUSDT');
    assert.equal(VENUES.okx.url('https://www.okx.com', 'BTC-USDT'), 'https://www.okx.com/api/v5/market/ticker?instId=BTC-USDT');
    assert.equal(VENUES.coinbase.url('https://api.exchange.coinbase.com', 'BTC-USDT'), 'https://api.exchange.coinbase.com/products/BTC-USDT/ticker');
    for (const v of Object.values(VENUES)) assert.ok(new URL(v.url(v.defaultBaseUrl, 'X')).pathname.startsWith(v.pathPrefix), v.id);
  });

  it('reads the venues’ own answer formats', () => {
    const okx = VENUES.okx.parse(200, '{"code":"0","msg":"","data":[{"instType":"SPOT","instId":"BTC-USDT","last":"60010.1","askPx":"60010.2","askSz":"0.5","bidPx":"60010.1","bidSz":"1.2","ts":"1794300000123"}]}');
    assert.ok(okx.ok);
    assert.deepEqual([okx.top.bid.toString(), okx.top.ask.toString(), okx.top.exchangeTs], ['60010.1', '60010.2', 1794300000123]);
    // Kraken answers under ITS canonical name (here XXBTZUSD for a pair asked as XBTUSD) and gives no time.
    const kraken = VENUES.kraken.parse(200, '{"error":[],"result":{"XXBTZUSD":{"a":["60012.50000","1","1.000"],"b":["60012.40000","2","2.000"],"c":["60012.5","0.01"]}}}');
    assert.ok(kraken.ok);
    assert.deepEqual([kraken.top.bid.toString(), kraken.top.ask.toString(), kraken.top.exchangeTs], ['60012.4', '60012.5', null]);
    const cb = VENUES.coinbase.parse(200, '{"ask":"60015.01","bid":"60015","volume":"812.4","trade_id":7,"price":"60015.01","size":"0.002","time":"2026-11-11T07:00:00.250Z"}');
    assert.ok(cb.ok);
    assert.deepEqual([cb.top.bid.toString(), cb.top.ask.toString(), cb.top.exchangeTs], ['60015', '60015.01', Date.parse('2026-11-11T07:00:00.250Z')]);
  });

  it('tells «the venue does not list the pair» from «the venue is broken», and never accepts a senseless price', () => {
    const unlisted = [
      VENUES.okx.parse(200, '{"code":"51001","msg":"Instrument ID does not exist","data":[]}'),
      VENUES.kraken.parse(200, '{"error":["EQuery:Unknown asset pair"]}'),
      VENUES.coinbase.parse(404, '{"message":"NotFound"}'),
    ];
    for (const a of unlisted) assert.deepEqual([a.ok, a.ok ? null : a.unsupported], [false, true]);
    const broken = [
      VENUES.okx.parse(200, '{"code":"50011","msg":"Too Many Requests","data":[]}'),
      VENUES.kraken.parse(200, '{"error":["EGeneral:Temporary lockout"]}'),
      VENUES.coinbase.parse(500, '{"message":"internal"}'),
      VENUES.okx.parse(502, '<html>Bad gateway</html>'),
      VENUES.kraken.parse(200, '{"error":[],"result":{}}'),
      VENUES.coinbase.parse(200, '{"ask":"0","bid":"0"}'),
      VENUES.coinbase.parse(200, '{"ask":"59000","bid":"60000"}'), // crossed
      VENUES.okx.parse(200, '{"code":"0","data":[{"askPx":"NaN","bidPx":"1"}]}'),
      VENUES.coinbase.parse(200, '{"ask":"-1","bid":"-2"}'),
    ];
    for (const a of broken) assert.deepEqual([a.ok, a.ok ? null : a.unsupported], [false, false], JSON.stringify(a));
  });
});

describe('Phase 12 aggregator: retries and recovery (manual clock, no sockets)', () => {
  function build(answer: () => Response | Promise<Response>, overrides: Record<string, string> = {}) {
    const clock = new ManualClock(1_800_000_000_000, 0.5);
    const config = loadConfig({ NODE_ENV: 'test', LIQUIDITY_SOURCES: 'okx', MARKET_PAIRS: 'BTC/USDT', LIQUIDITY_POLL_MS: '1000', LIQUIDITY_MAX_BACKOFF_MS: '20000', LIQUIDITY_MIN_SOURCES: '1', ...overrides });
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return answer();
    }) as unknown as typeof fetch;
    const top = { bid: { price: D('60000'), size: D('1') }, ask: { price: D('60000.5'), size: D('1') }, updateId: 1, exchangeTs: clock.now(), receivedAt: clock.now() };
    const market = { getState: () => ({ status: 'live', reconnects: 0 }) as never, getTopOfBook: () => ({ ...top, receivedAt: clock.now(), exchangeTs: clock.now() }), getBookSnapshot: () => null };
    const pair = config.markets.pairs[0];
    assert.ok(pair !== undefined);
    const agg = new LiquidityAggregator({ config: config.liquidity, pairs: [{ config: pair, market }], http: new OutboundHttp({ rules: outboundRules(config), timeoutMs: 1_000, maxBytes: 100_000, fetchImpl }), clock, logger: silentLogger, executionName: 'Bybit' });
    return { agg, clock, calls: () => calls };
  }
  const okx = (bid: string, ask: string) => new Response(JSON.stringify({ code: '0', data: [{ bidPx: bid, askPx: ask, ts: '1' }] }), { status: 200 });

  it('a failing venue is asked less and less often (×2 up to the cap, with jitter) and returns by itself', async () => {
    let healthy = false;
    const { agg, clock, calls } = build(() => (healthy ? okx('60001', '60002') : new Response('{}', { status: 500 })));
    const pauses: number[] = [];
    for (let i = 0; i < 7; i++) {
      await agg.pollDue();
      const next = agg.stats()[0]?.nextInMs ?? 0;
      pauses.push(next);
      clock.advance(i < 6 ? next : next - 1);
    }
    // pollMs 1000, random 0.5 → pause = min(20000, 1000 × 2^failures) × 0.75
    assert.deepEqual(pauses, [1500, 3000, 6000, 12000, 15000, 15000, 15000]);
    assert.equal(calls(), 7);
    const down = agg.view('BTCUSDT');
    assert.deepEqual([down?.sources[1]?.status, down?.sources[1]?.failures, down?.quality], ['down', 7, 'insufficient']);
    // Asking before its time does nothing: no request storm against a venue that is down.
    healthy = true;
    await agg.pollDue();
    assert.equal(calls(), 7);
    clock.advance(1);
    await agg.pollDue();
    assert.equal(calls(), 8);
    const back = agg.view('BTCUSDT');
    assert.deepEqual([back?.sources[1]?.status, back?.sources[1]?.failures, back?.sources[1]?.lastError, back?.quality], ['live', 0, null, 'ok']);
    assert.equal(agg.stats()[0]?.nextInMs, 1000, 'back to the normal pace');
  });

  it('an old price is not used: after the stale limit the venue leaves the comparison', async () => {
    let fail = false;
    const { agg, clock } = build(() => (fail ? Promise.reject(new Error('socket hang up')) : okx('60001', '60002')), { LIQUIDITY_STALE_AFTER_MS: '5000' });
    await agg.pollDue();
    assert.equal(agg.view('BTCUSDT')?.consensus.sources, 1);
    fail = true;
    clock.advance(6_000);
    await agg.pollDue();
    const v = agg.view('BTCUSDT');
    assert.deepEqual([v?.sources[1]?.status, v?.sources[1]?.bid, v?.consensus.sources, v?.quality], ['stale', '60001', 0, 'insufficient']);
    assert.match(v?.sources[1]?.lastError ?? '', /Request failed/);
  });

  it('the difference is counted from the middle of the venues; the limit decides', async () => {
    // Execution mid 60000.25; the venue at 60600.5 → execution is 0.9905 % below it.
    const { agg } = build(() => okx('60600', '60601'));
    await agg.pollDue();
    const v = agg.view('BTCUSDT');
    assert.deepEqual([v?.consensus.mid, v?.executionDeviationPercent, v?.quality, v?.sources[1]?.deviationPercent], ['60600.5', '-0.9905', 'ok', '1.0004']);
    const strict = build(() => okx('60600', '60601'), { LIQUIDITY_MAX_DEVIATION_PERCENT: '0.5', LIQUIDITY_GUARD: 'block' });
    await strict.agg.pollDue();
    assert.equal(strict.agg.view('BTCUSDT')?.quality, 'deviation');
    assert.match(strict.agg.blockReason('BTCUSDT') ?? '', /расходится с другими биржами на -0\.9905%/);
    assert.equal(agg.blockReason('BTCUSDT'), null, 'guard=warn never refuses');
  });
});

describe('Phase 12 price sources through the real server', () => {
  let bybit: FakeBybitServer;
  let venues: FakeVenuesServer;
  let stack: Stack;
  const liquidity = async (symbol = 'BTCUSDT'): Promise<LiquidityView> => {
    const res = await http(stack, `/v1/market/liquidity?symbol=${symbol}`);
    assert.equal(res.status, 200);
    return (res.body.data as LiquidityOverview).pairs[0] as LiquidityView;
  };
  const source = (v: LiquidityView, id: string) => v.sources.find((s) => s.id === id) as LiquiditySourceView;
  const env = (guard: string) => ({
    LIQUIDITY_SOURCES: 'okx,kraken,coinbase',
    OKX_REST_URL: venues.url,
    KRAKEN_REST_URL: venues.url,
    COINBASE_REST_URL: venues.url,
    ALLOW_INSECURE_FEED: 'true',
    LIQUIDITY_POLL_MS: '200',
    LIQUIDITY_TIMEOUT_MS: '400',
    LIQUIDITY_STALE_AFTER_MS: '1500',
    LIQUIDITY_MAX_BACKOFF_MS: '600',
    LIQUIDITY_GUARD: guard,
    MARKET_PAIRS: 'BTC/USDT,SOL/USDT',
  });

  before(async () => {
    bybit = new FakeBybitServer({ deltaIntervalMs: 50, symbols: { BTCUSDT: { price: 60_000, step: 0.5 }, SOLUSDT: { price: 150, step: 0.01 } } });
    venues = new FakeVenuesServer({ prices: { BTCUSDT: 60_000, SOLUSDT: 150 } });
    await venues.start();
    stack = await startStack(await bybit.start(), env('block'));
    await waitLive(stack);
  });
  after(async () => {
    await stack.app.stop();
    await venues.stop();
    await bybit.stop();
  });
  const reset = async () => {
    for (const v of ['okx', 'kraken', 'coinbase'] as const) {
      venues.setMode(v, 'ok');
      venues.setDelay(v, 0);
    }
    venues.setOffset('okx', 0.01);
    venues.setOffset('kraken', -0.02);
    venues.setOffset('coinbase', 0.03);
    venues.setListed('coinbase', 'SOLUSDT', true);
    venues.setPrice('BTCUSDT', 60_000);
    bybit.movePrice('BTCUSDT', 60_000);
    await waitFor(async () => {
      const v = await liquidity();
      return v.quality === 'ok' && v.consensus.sources === 3 && source(v, 'execution').bid === '60000';
    }, 6_000, 'three venues live and agreeing');
  };

  it('shows the execution feed first and three venues under their own pair names, never as VeltriX prices', async () => {
    await reset();
    const res = await http(stack, '/v1/market/liquidity?symbol=BTCUSDT');
    const overview = res.body.data as LiquidityOverview;
    assert.equal(overview.enabled, true);
    assert.match(overview.disclosure, /только по стакану Bybit.*не торгует/);
    const v = overview.pairs[0] as LiquidityView;
    assert.deepEqual(v.sources.map((s) => [s.id, s.role, s.venueSymbol, s.status]), [
      ['execution', 'execution', 'BTCUSDT', 'live'],
      ['okx', 'reference', 'BTC-USDT', 'live'],
      ['kraken', 'reference', 'XBTUSDT', 'live'],
      ['coinbase', 'reference', 'BTC-USDT', 'live'],
    ]);
    // Raw venue prices: 60000 ± offset, a 0.01 % wide book. The median of three is OKX (+0.01 %).
    assert.deepEqual([source(v, 'okx').bid, source(v, 'okx').ask], ['60003.00', '60009.00'].map((x) => String(Number(x))));
    assert.equal(v.consensus.mid, source(v, 'okx').mid);
    assert.equal(v.consensus.sources, 3);
    assert.equal(v.quality, 'ok');
    assert.ok(Math.abs(Number(v.executionDeviationPercent)) < 0.05, v.executionDeviationPercent ?? '');
    for (const s of v.sources.slice(1)) assert.ok(s.latencyMs !== null && s.ageMs !== null && s.ageMs < 1500, s.id);
    // The quote VeltriX trades at is the Bybit book with the spread — not any venue's price.
    const quote = (await http(stack, '/v1/market/quote?symbol=BTCUSDT')).body.data;
    assert.deepEqual([quote.bid, quote.ask], ['59940', '60060.51']);
    // All pairs at once; an unknown pair is refused.
    const all = (await http(stack, '/v1/market/liquidity')).body.data as LiquidityOverview;
    assert.deepEqual(all.pairs.map((p) => p.symbol), ['BTCUSDT', 'SOLUSDT']);
    assert.equal((await http(stack, '/v1/market/liquidity?symbol=NOPE')).status, 400);
  });

  it('a venue that breaks is marked down, the others keep the comparison alive, and it comes back by itself', async () => {
    await reset();
    venues.setMode('kraken', 'error');
    const down = await waitFor(async () => {
      const v = await liquidity();
      return source(v, 'kraken').status === 'down' ? v : null;
    }, 6_000, 'kraken marked down');
    assert.ok(source(down, 'kraken').failures >= 3);
    assert.match(source(down, 'kraken').lastError ?? '', /Kraken|HTTP 500|not JSON/i);
    assert.deepEqual([down.consensus.sources, down.quality, source(down, 'okx').status, source(down, 'coinbase').status], [2, 'ok', 'live', 'live']);
    // While it is down it is asked less often than the healthy ones.
    const before = { ...venues.requests };
    await new Promise((r) => setTimeout(r, 1_200));
    const krakenAsked = venues.requests.kraken - before.kraken;
    const okxAsked = venues.requests.okx - before.okx;
    assert.ok(krakenAsked < okxAsked, `kraken ${krakenAsked} requests, okx ${okxAsked}`);
    venues.setMode('kraken', 'ok');
    const back = await waitFor(async () => {
      const v = await liquidity();
      return source(v, 'kraken').status === 'live' ? v : null;
    }, 6_000, 'kraken back');
    assert.deepEqual([source(back, 'kraken').failures, source(back, 'kraken').lastError, back.consensus.sources], [0, null, 3]);
  });

  it('a venue that hangs is cut off by the timeout and does not hold the others', async () => {
    await reset();
    venues.setMode('coinbase', 'hang');
    const v = await waitFor(async () => {
      const now = await liquidity();
      return /timed out/i.test(source(now, 'coinbase').lastError ?? '') ? now : null;
    }, 6_000, 'coinbase timed out');
    assert.ok(source(v, 'coinbase').failures >= 1);
    assert.deepEqual([source(v, 'okx').status, source(v, 'kraken').status], ['live', 'live']);
    assert.ok((source(v, 'okx').ageMs ?? 9_999) < 1_000, 'OKX kept updating while Coinbase hung');
  });

  it('a slow venue shows its delay; a pair the venue does not list is «unsupported», not an outage', async () => {
    await reset();
    venues.setDelay('okx', 120);
    venues.setListed('coinbase', 'SOLUSDT', false);
    const btc = await waitFor(async () => {
      const v = await liquidity();
      return (source(v, 'okx').latencyMs ?? 0) >= 60 ? v : null;
    }, 6_000, 'okx latency visible');
    assert.ok((source(btc, 'kraken').latencyMs ?? 999) < 60, 'the others stay fast');
    const sol = await waitFor(async () => {
      const v = await liquidity('SOLUSDT');
      return source(v, 'coinbase').status === 'unsupported' ? v : null;
    }, 6_000, 'coinbase without SOL');
    assert.deepEqual([source(sol, 'coinbase').venueSymbol, sol.consensus.sources, sol.quality, source(sol, 'kraken').venueSymbol], ['SOL-USDT', 2, 'ok', 'SOLUSDT']);
    assert.equal(source(await liquidity(), 'coinbase').status, 'live', 'BTC on Coinbase is not affected');
  });

  it('one venue with a wild price does not move the middle; a wrong EXECUTION price is caught, audited and — with guard=block — orders wait', async () => {
    await reset();
    const user = await register(stack);
    const order = (id: string) => http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: id, symbol: 'BTCUSDT', side: 'BUY', quantity: '0.001' }, user.auth));
    const first = await order('liq-ok-0001');
    assert.equal(first.status, 201, JSON.stringify(first.body));

    // 1. Kraken alone shows +5 %: the median of three ignores it.
    venues.setOffset('kraken', 5);
    const outlier = await waitFor(async () => {
      const v = await liquidity();
      return Number(source(v, 'kraken').deviationPercent) > 4 ? v : null;
    }, 6_000, 'kraken outlier visible');
    assert.equal(outlier.quality, 'ok');
    assert.ok(Math.abs(Number(outlier.executionDeviationPercent)) < 0.1);
    const second = await order('liq-ok-0002');
    assert.equal(second.status, 201, JSON.stringify(second.body));
    // SOL has only two venues here (Coinbase does not list it since the previous test): when the two
    // disagree by more than the limit there is no telling who is wrong — «insufficient», nothing is refused.
    const split = await waitFor(async () => {
      const v = await liquidity('SOLUSDT');
      return Number(source(v, 'kraken').deviationPercent) > 4 ? v : null;
    }, 6_000, 'kraken outlier on SOL');
    assert.deepEqual([split.consensus.sources, split.quality, split.executionDeviationPercent], [2, 'insufficient', null]);
    const sol = await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: 'liq-sol-0001', symbol: 'SOLUSDT', side: 'BUY', quantity: '0.1' }, user.auth));
    assert.equal(sol.status, 201, JSON.stringify(sol.body));
    venues.setOffset('kraken', -0.02);
    await waitFor(async () => (await liquidity('SOLUSDT')).quality === 'ok', 6_000, 'SOL venues agree again');

    // 2. The execution feed itself jumps 3 % while every venue stays: that is a bad price.
    bybit.movePrice('BTCUSDT', 61_800);
    const bad = await waitFor(async () => {
      const v = await liquidity();
      return v.quality === 'deviation' ? v : null;
    }, 6_000, 'deviation detected');
    assert.ok(Number(bad.executionDeviationPercent) > 2.9 && Number(bad.executionDeviationPercent) < 3.1, bad.executionDeviationPercent ?? '');
    const refused = await order('liq-bad-0001');
    assert.deepEqual([refused.status, refused.body.error.code], [503, 'PRICE_CHECK_FAILED']);
    assert.match(refused.body.error.message, /расходится с другими биржами/);
    const oco = await http(stack, '/v1/demo/orders/oco', jsonPost({ clientOrderId: 'liq-bad-oco1', symbol: 'BTCUSDT', side: 'SELL', quantity: '0.001', limitPrice: '63000', stopPrice: '60000' }, user.auth));
    assert.equal(oco.body.error.code, 'PRICE_CHECK_FAILED');
    // Nothing was created for the refused requests; the other pair trades.
    assert.equal(stack.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM demo_orders WHERE client_order_id LIKE 'liq-bad-%'")?.n, 0);
    const other = await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: 'liq-sol-0002', symbol: 'SOLUSDT', side: 'BUY', quantity: '0.1' }, user.auth));
    assert.equal(other.status, 201, JSON.stringify(other.body));
    // The trail: the quality change and the refused orders, without prices of the user or any personal data.
    const trail = () => stack.app.db.all<{ event: string; details: string }>("SELECT event, details FROM audit_log WHERE event LIKE 'liquidity.%' ORDER BY seq");
    // The change is written on the aggregator's next tick (within a second in production, 200 ms here).
    await waitFor(() => trail().some((a) => a.event === 'liquidity.quality' && /"to":"deviation"/.test(a.details) && /"symbol":"BTCUSDT"/.test(a.details)), 3_000, 'quality change audited');
    const audit = trail();
    assert.equal(audit.filter((a) => a.event === 'liquidity.order_blocked').length, 2);

    // 3. The price comes back: orders are accepted again, the same request id included.
    bybit.movePrice('BTCUSDT', 60_000);
    await waitFor(async () => (await liquidity()).quality === 'ok', 6_000, 'quality back to ok');
    const again = await order('liq-bad-0001');
    assert.equal(again.status, 201, JSON.stringify(again.body));
  });

  it('without enough live venues there is nothing to compare with — and nothing is refused', async () => {
    await reset();
    const user = await register(stack);
    venues.setMode('okx', 'garbage');
    venues.setMode('kraken', 'crossed');
    bybit.movePrice('BTCUSDT', 61_800);
    const v = await waitFor(async () => {
      const now = await liquidity();
      return now.quality === 'insufficient' && now.consensus.sources === 1 ? now : null;
    }, 8_000, 'only one venue left');
    assert.equal(v.executionDeviationPercent, null);
    assert.match(source(v, 'kraken').lastError ?? '', /crossed/);
    assert.equal((await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: 'liq-ins-0001', symbol: 'BTCUSDT', side: 'BUY', quantity: '0.001' }, user.auth))).status, 201);
  });
});

describe('Phase 12 price sources: what the server may ask the venues', () => {
  it('GET on public market data only; nothing else leaves the server', () => {
    const config = loadConfig({});
    const venueRules = outboundRules(config).filter((r) => /okx|kraken|coinbase/.test(r.origin));
    assert.deepEqual(venueRules.map((r) => [r.origin, r.methods.join(), r.pathPrefixes.join()]), [
      ['https://www.okx.com', 'GET', '/api/v5/market/'],
      ['https://api.kraken.com', 'GET', '/0/public/'],
      ['https://api.exchange.coinbase.com', 'GET', '/products/'],
    ]);
    const client = new OutboundHttp({ rules: outboundRules(config), timeoutMs: 1_000, maxBytes: 1_000 });
    for (const [method, url] of [
      ['POST', 'https://www.okx.com/api/v5/market/ticker'],
      ['GET', 'https://www.okx.com/api/v5/trade/order'],
      ['GET', 'https://www.okx.com/api/v5/account/balance'],
      ['GET', 'https://api.kraken.com/0/private/Balance'],
      ['POST', 'https://api.kraken.com/0/private/AddOrder'],
      ['GET', 'https://api.exchange.coinbase.com/accounts'],
      ['POST', 'https://api.exchange.coinbase.com/orders'],
      ['GET', 'https://api.binance.com/api/v3/ticker/bookTicker'],
    ] as const) assert.equal(client.isAllowed(method, url), false, `${method} ${url}`);
    assert.equal(client.isAllowed('GET', 'https://api.kraken.com/0/public/Ticker?pair=XBTUSDT'), true);
  });

  it('LIQUIDITY_SOURCES=off: no venue is asked, the API says the comparison is off', async () => {
    const config = loadConfig({ LIQUIDITY_SOURCES: 'off' });
    assert.deepEqual(outboundRules(config).filter((r) => /okx|kraken|coinbase/.test(r.origin)), []);
    assert.throws(() => loadConfig({ LIQUIDITY_SOURCES: 'okx,binance' }), /unknown source "binance"/);
    const bybit = new FakeBybitServer({ deltaIntervalMs: 50 });
    const stack = await startStack(await bybit.start());
    const overview = (await http(stack, '/v1/market/liquidity')).body.data as LiquidityOverview;
    assert.deepEqual([overview.enabled, overview.pairs.length], [false, 0]);
    assert.match(overview.disclosure, /Bybit/);
    await stack.app.stop();
    await bybit.stop();
  });
});
