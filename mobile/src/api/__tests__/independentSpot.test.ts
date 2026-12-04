import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { ApiError, createMemoryTokenStore, VeltrixApi } from '../client';
import { parseSpotExecutions, parseSpotTradePage, parseIndependentSpotBook, parseIndependentSpotMarkets, selectIndependentSpotMarket } from '../independentSpot';
import { parseSpotHours, parseSpotCandles, SPOT_CANDLE_INTERVALS, spotCandleStep, spotCandleSlot } from '../spotCandles';

const market = {
  symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', tickSize: '0.01', qtyStep: '0.00000001',
  minQty: '0.00000001', minNotional: '0', state: 'AVAILABLE',
};
const book = { symbol: market.symbol, sequence: '9007199254740993', bids: [], asks: [], serverTime: 1796238244000 };
const urls = ['/v1/exchange/markets', '/v1/exchange/markets/BTCUSDT/book'];

test('independent catalog distinguishes empty from unknown, unavailable and duplicate market records', () => {
  assert.deepEqual(parseIndependentSpotMarkets({ items: [] }), []);
  assert.deepEqual(parseIndependentSpotMarkets({ items: [market] }), [{ symbol: market.symbol, base: market.base, quote: market.quote, tickSize: market.tickSize,
    qtyStep: market.qtyStep, minQty: market.minQty, minNotional: market.minNotional }]);
  assert.equal(parseIndependentSpotMarkets(undefined), null);
  assert.equal(parseIndependentSpotMarkets({ items: [market, market] }), null);
  assert.equal(parseIndependentSpotMarkets({ items: [{ ...market, state: 'CLOSED' }] }), null);
  assert.equal(parseIndependentSpotMarkets({ items: [{ ...market, quote: 'ETH' }] }), null);
});

test('independent depth preserves exact decimal quantities and opaque sequence strings', () => {
  const bid = { price: '9007199254740993.01', quantity: '0.00000001' };
  const full = { ...book, bids: [bid] };
  assert.deepEqual(parseIndependentSpotBook(full, market.symbol), full);
  assert.deepEqual(parseIndependentSpotBook(book, market.symbol), book);
  assert.equal(parseIndependentSpotBook(book, 'ETHUSDT'), null);
  assert.equal(parseIndependentSpotBook({ ...book, sequence: 10 }, market.symbol), null);
  assert.equal(parseIndependentSpotBook({ ...book, serverTime: 9e15 }, market.symbol), null);
  assert.equal(parseIndependentSpotBook({ ...book, bids: [{ price: 42, quantity: '2' }] }, market.symbol), null);
  assert.equal(parseIndependentSpotBook({ ...book, bids: [{ price: '42', quantity: '0.000' }] }, market.symbol), null);
});

test('independent market reads are public and never touch DEMO, LIVE or an external market endpoint', async () => {
  const calls: string[] = [];
  let available = true;
  const api = new VeltrixApi({
    baseUrl: 'https://veltrix.example',
    tokens: createMemoryTokenStore('private-session'),
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.host, 'veltrix.example');
      assert.equal(init?.method, 'GET');
      assert.equal(new Headers(init?.headers).has('authorization'), false);
      calls.push(url.pathname);
      if (url.pathname === urls[0]) return Response.json({ ok: true, data: { items: [market] } });
      if (available) return Response.json({ ok: true, data: book });
      return Response.json({ ok: false, error: { code: 'FEATURE_DISABLED', message: 'Closed' } }, { status: 503 });
    },
  });
  const result = await api.independentSpotMarkets();
  assert.equal(result[0]?.symbol, market.symbol);
  assert.deepEqual(await api.independentSpotBook(market.symbol), book);
  available = false;
  await assert.rejects(api.independentSpotBook(market.symbol), (error) =>
    error instanceof ApiError && error.status === 503 && error.code === 'FEATURE_DISABLED');
  assert.deepEqual(calls, [...urls, urls[1]]);
});

test('recent executions keep exact wire amounts and reject another market or a damaged row', () => {
  const row = { id: 'execution-1', symbol: 'BTCUSDT', price: '123456789012345.12345678',
    quantity: '0.00000001', takerSide: 'SELL', executedAt: 1700000000000 };
  const parsed = parseSpotExecutions({ items: [row] }, row.symbol);
  assert.equal(parsed?.[0].price, row.price);
  assert.equal(parsed?.[0].quantity, row.quantity);
  assert.deepEqual(parseSpotExecutions({ items: [] }, row.symbol), []);
  assert.equal(parseSpotExecutions({ items: [row] }, 'ETHUSDT'), null);
  assert.equal(parseSpotExecutions({ items: [{ ...row, price: 42 }] }, row.symbol), null);
  assert.equal(parseSpotExecutions({ items: [row, row] }, row.symbol), null);
});

test('independent candles require a displayable UTC window and exact OHLC bounds', () => {
  const hourMs = 3_600_000;
  const candle = { openTime: 0, open: '1.0000000000000001', high: '1.0000000000000002',
    low: '1.0000000000000000', close: '1.0000000000000002', volume: '0.1' };
  const window = { symbol: market.symbol, interval: '1h', from: 0, until: 24 * hourMs, candles: [candle] };
  assert.deepEqual(parseSpotHours(window, market.symbol)?.candles, [candle]);
  assert.equal(parseSpotHours({ ...window, candles: [{ ...candle, high: '1.0000000000000001' }] }, market.symbol), null);
  assert.equal(parseSpotHours({ ...window, candles: [{ ...candle, low: '1.0000000000000002' }] }, market.symbol), null);
  const from = 8_640_000_000_000_000 + hourMs;
  assert.equal(parseSpotHours({ ...window, from, until: from + 24 * hourMs, candles: [{ ...candle, openTime: from }] }, market.symbol), null);
});


test('multi-market selection retains the exact pair on refresh and requires a choice if removed', () => {
  const eth = { ...market, symbol: 'ETHUSDT', base: 'ETH' };
  const catalog = parseIndependentSpotMarkets({ items: [market, eth] })!;
  assert.equal(selectIndependentSpotMarket(catalog)?.symbol, 'BTCUSDT');
  assert.equal(selectIndependentSpotMarket(catalog, 'ETHUSDT')?.base, 'ETH');
  // Refresh may return a different order or a smaller catalog.
  const reversed = parseIndependentSpotMarkets({ items: [eth, market] })!;
  assert.equal(selectIndependentSpotMarket(reversed, 'ETHUSDT')?.symbol, 'ETHUSDT');
  assert.equal(selectIndependentSpotMarket([catalog[0]], 'ETHUSDT'), undefined);
  assert.equal(selectIndependentSpotMarket(catalog, 'SOLUSDT'), undefined);
  assert.equal(selectIndependentSpotMarket([], undefined), undefined);
});

test('parallel reads for BTC/ETH reject crossed responses and never hand another pair to the UI', async () => {
  const ethBook = { ...book, symbol: 'ETHUSDT', bids: [{ price: '2000.01', quantity: '1' }] };
  const calls: string[] = [];
  let crossed = false;
  const api = new VeltrixApi({
    baseUrl: 'https://veltrix.example',
    tokens: createMemoryTokenStore('private-session'),
    fetchImpl: async (input) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      const requested = path.includes('/ETHUSDT/');
      return Response.json({ ok: true, data: requested !== crossed ? ethBook : book });
    },
  });
  const [btc, eth] = await Promise.all([api.independentSpotBook('BTCUSDT'), api.independentSpotBook('ETHUSDT')]);
  assert.deepEqual(btc, book);
  assert.deepEqual(eth, ethBook);
  crossed = true;
  await assert.rejects(api.independentSpotBook('ETHUSDT'), (error) => error instanceof ApiError && error.code === 'BAD_RESPONSE');
  assert.equal(parseSpotHours({ symbol: 'BTCUSDT', interval: '1h', from: 0, until: 86400000, candles: [] }, 'ETHUSDT'), null);
  assert.deepEqual(calls, ['/v1/exchange/markets/BTCUSDT/book', '/v1/exchange/markets/ETHUSDT/book', '/v1/exchange/markets/ETHUSDT/book']);
});

test('market fee schedule is optional for older servers but validated as a complete pair', () => {
  const fees = { makerFeePercent: '0.1', takerFeePercent: '0.2' };
  assert.equal(parseIndependentSpotMarkets({ items: [{ ...market, ...fees }] })?.[0].makerFeePercent, '0.1');
  for (const bad of [{ makerFeePercent: '0.1' }, { ...fees, makerFeePercent: '-1' },
    { ...fees, takerFeePercent: '101' }, { ...fees, takerFeePercent: 0.2 }, { ...fees, takerFeePercent: null }]) {
    assert.equal(parseIndependentSpotMarkets({ items: [{ ...market, ...bad }] }), null);
  }
});

test('all seven candle intervals validate their exact boundaries and preserve sparse slots', () => {
  for (const interval of SPOT_CANDLE_INTERVALS) {
    const step = spotCandleStep[interval];
    const offset = interval === '1w' ? 4 * spotCandleStep['1d'] : 0;
    const from = offset + 3000 * step;
    const until = from + 24 * step;
    const row = { openTime: from + 5 * step, open: '9007199254740993.01',
      high: '9007199254740993.02', low: '9007199254740993.01', close: '9007199254740993.02', volume: '0.01' };
    const window = { symbol: market.symbol, interval, from, until, candles: [row] };
    const parsed = parseSpotCandles(window, market.symbol, interval);
    assert.ok(parsed);
    assert.equal(spotCandleSlot(parsed, row.openTime), 5);
    assert.equal(parseSpotCandles({ ...window, until: until + 1 }, market.symbol, interval), null);
    assert.equal(parseSpotCandles({ ...window, candles: [{ ...row, openTime: from - step }] }, market.symbol, interval), null);
    assert.equal(parseSpotCandles({ ...window, candles: [row, row] }, market.symbol, interval), null);
    assert.equal(parseSpotCandles({ ...window, candles: [{ ...row, openTime: row.openTime + 1 }] }, market.symbol, interval), null);
  }
  const monday = Date.UTC(2026, 11, 7);
  const week = spotCandleStep['1w'];
  assert.ok(parseSpotCandles({ symbol: market.symbol, interval: '1w', from: monday - 24 * week, until: monday, candles: [] }, market.symbol, '1w'));
  assert.equal(parseSpotCandles({ symbol: market.symbol, interval: '1w', from: monday - 24 * week + 86_400_000, until: monday + 86_400_000, candles: [] }, market.symbol, '1w'), null);
});

test('public trade pages validate exclusive opaque cursors without rounding or using trade IDs as cursors', () => {
  const row = { id: '4', symbol: market.symbol, price: '1.01', quantity: '0.2', takerSide: 'BUY', executedAt: 1700000000000 };
  const first = { ...row, sequence: '9007199254740995' };
  const second = { ...row, id: '3', sequence: '9007199254740993' };
  const page = { items: [first, second], nextCursor: second.sequence };
  assert.equal(parseSpotTradePage(page, market.symbol, 2, null)?.nextCursor, second.sequence);
  assert.equal(parseSpotTradePage(page, market.symbol, 2, first.sequence), null);
  assert.equal(parseSpotTradePage({ ...page, nextCursor: second.id }, market.symbol, 2, null), null);
  assert.equal(parseSpotTradePage({ ...page, items: [second, first] }, market.symbol, 2, null), null);
  assert.equal(parseSpotTradePage(page, market.symbol, 3, null), null);
  assert.equal(parseSpotTradePage({ items: [], nextCursor: null }, market.symbol, 2, second.sequence)?.nextCursor, null);
});

test('chart and historical page requests stay public, preserve parameters and reject crossed responses', async () => {
  const calls: string[] = [];
  let bad = false;
  const api = new VeltrixApi({ baseUrl: 'https://veltrix.example', tokens: createMemoryTokenStore('private'),
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      assert.equal(new Headers(init?.headers).has('authorization'), false);
      calls.push(url.pathname + url.search);
      const data = url.pathname.endsWith('/candles')
        ? { symbol: bad ? 'ETHUSDT' : market.symbol, interval: '5m', from: 0, until: 24 * 300_000, candles: [] }
        : { items: [], nextCursor: null };
      return Response.json({ ok: true, data });
    } });
  assert.equal((await api.independentSpotCandles(market.symbol, '5m')).interval, '5m');
  assert.deepEqual(await api.independentSpotTrades(market.symbol, 10, '9007199254740993'), { items: [], nextCursor: null });
  bad = true;
  await assert.rejects(api.independentSpotCandles(market.symbol, '5m'), (error) => error instanceof ApiError && error.code === 'BAD_RESPONSE');
  await assert.rejects(api.independentSpotTrades(market.symbol, 10, '01'), (error) => error instanceof ApiError && error.code === 'BAD_RESPONSE');
  assert.deepEqual(calls, ['/v1/exchange/markets/BTCUSDT/candles?interval=5m&limit=24',
    '/v1/exchange/markets/BTCUSDT/trades?limit=10&before=9007199254740993',
    '/v1/exchange/markets/BTCUSDT/candles?interval=5m&limit=24']);
});
