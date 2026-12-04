import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { startStack, waitFor, register, http, jsonPost } from './e2e-support.ts';
import type { SpotStreamState } from '../../mobile/src/api/spotMarketStream.ts';

const clientUrl = new URL('../../mobile/src/api/spotMarketStream.ts', import.meta.url);
const btc = { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', tickSize: '0.01', quantityStep: '0.001', minNotional: '1' };
const eth = { ...btc, symbol: 'ETHUSDT', base: 'ETH' };

test('mobile independent Spot stream receives real two-market books and reconnects with a new snapshot', { skip: !existsSync(clientUrl) }, async () => {
  const { subscribeSpotMarket } = await import(clientUrl.href) as typeof import('../../mobile/src/api/spotMarketStream.ts');
  const stack = await startStack('ws://127.0.0.1:1', { MARKET_DATA_MODE: 'simulated' }, undefined, { sandboxSpot: [btc, eth] });
  const states: SpotStreamState[] = [];
  let refreshes = 0;
  let stop = subscribeSpotMarket({ url: stack.wsUrl, symbol: eth.symbol, reconnectBaseMs: 20,
    onState: state => states.push(state), onHistoryChanged: () => { refreshes++; } });
  try {
    await waitFor(() => states.at(-1)?.book?.symbol === eth.symbol, 3000, 'ETH snapshot');
    const seller = await register(stack);
    const buyer = await register(stack);
    const order = (symbol: string, side: string, price: string, key: string, auth: Record<string, string>) =>
      http(stack, '/v1/exchange/spot/orders', jsonPost({ clientRequestId: key, symbol, type: 'LIMIT',
        side, limitPrice: price, quantity: '0.1', timeInForce: 'GTC' }, auth));
    assert.equal((await order(btc.symbol, 'SELL', '50000', 'btc', seller.auth)).status, 202);
    assert.equal((await order(eth.symbol, 'SELL', '2000', 'eth', seller.auth)).status, 202);
    await waitFor(() => states.at(-1)?.book?.asks[0]?.price === '2000', 3000, 'ETH depth');
    assert.equal((await order(eth.symbol, 'BUY', '2000', 'eth-buy', buyer.auth)).status, 202);
    await waitFor(() => refreshes >= 2 && states.at(-1)?.book?.asks.length === 0, 3000, 'ETH fill');
    stack.app.wsApi.stop();
    await waitFor(() => states.at(-1)?.status === 'reconnecting', 3000, 'disconnect');
    assert.equal(states.at(-1)?.book, null);
    stack.app.wsApi.start();
    await waitFor(() => states.at(-1)?.status === 'live' && refreshes >= 3, 3000, 'new anchor');
    assert.ok(states.every(s => !s.book || s.book.symbol === eth.symbol));
    stop();
    states.length = 0;
    stop = subscribeSpotMarket({ url: stack.wsUrl, symbol: btc.symbol, onState: s => states.push(s), onHistoryChanged: () => {} });
    await waitFor(() => states.at(-1)?.book?.asks[0]?.price === '50000', 3000, 'BTC snapshot');
    assert.ok(states.every(s => !s.book || s.book.symbol === btc.symbol));
  } finally { stop(); await stack.app.stop(); }
});

test('focused private account refresh follows a fill on another market without a public socket', { skip: !existsSync(clientUrl) }, async () => {
  const { VeltrixApi, createMemoryTokenStore } = await import(new URL('../../mobile/src/api/client.ts', import.meta.url).href) as typeof import('../../mobile/src/api/client.ts');
  const { startSpotAccountRefresh } = await import(new URL('../../mobile/src/api/spotAccountRefresh.ts', import.meta.url).href) as typeof import('../../mobile/src/api/spotAccountRefresh.ts');
  const stack = await startStack('ws://127.0.0.1:1', { MARKET_DATA_MODE: 'simulated' }, undefined, { sandboxSpot: [btc, eth] });
  try {
    const alice = await register(stack);
    const bob = await register(stack);
    const api = new VeltrixApi({ baseUrl: stack.base, tokens: createMemoryTokenStore(alice.token) });
    const result: { latest: Awaited<ReturnType<typeof api.independentSpotAccountView>> | null } = { latest: null };
    const refresh = startSpotAccountRefresh({ intervalMs: 50, minIntervalMs: 20,
      refresh: async signal => { const view = await api.independentSpotAccountView(5, signal); if (!signal.aborted) result.latest = view; },
    });
    try {
      await waitFor(() => result.latest !== null, 3000, 'initial private snapshot');
      const order = (side: string, key: string, auth: Record<string, string>) => http(stack, '/v1/exchange/spot/orders',
        jsonPost({ clientRequestId: key, symbol: eth.symbol, type: 'LIMIT', side, limitPrice: '2000', quantity: '0.1', timeInForce: 'GTC' }, auth));
      const buy = await order('BUY', 'alice-eth', alice.auth);
      assert.equal(buy.status, 202);
      await waitFor(() => result.latest?.orders.items[0]?.status === 'OPEN' && result.latest.balances.some(b => b.asset === 'USDT' && b.locked === '200'), 3000, 'reserved');
      const sell = await order('SELL', 'bob-eth', bob.auth);
      assert.equal(sell.status, 202);
      await waitFor(() => result.latest?.orders.items[0]?.status === 'FILLED' && result.latest.balances.some(b => b.asset === 'ETH' && b.available === '1.0999'), 3000, 'filled and credited');
      assert.deepEqual(result.latest!.orders.items.map(row => row.id), [buy.body.data.sequence]);
      assert.equal(result.latest!.balances.find(row => row.asset === 'USDT')?.locked, '0');
    } finally { refresh.stop(); }
  } finally { await stack.app.stop(); }
});

test('mobile chart intervals and exclusive trade cursor work against committed local markets', { skip: !existsSync(clientUrl) }, async () => {
  const { VeltrixApi, createMemoryTokenStore } = await import(new URL('../../mobile/src/api/client.ts', import.meta.url).href) as typeof import('../../mobile/src/api/client.ts');
  const { SPOT_CANDLE_INTERVALS } = await import(new URL('../../mobile/src/api/spotCandles.ts', import.meta.url).href) as typeof import('../../mobile/src/api/spotCandles.ts');
  const { spotMarketAnalytics } = await import(new URL('../../mobile/src/api/spotMarketAnalytics.ts', import.meta.url).href) as typeof import('../../mobile/src/api/spotMarketAnalytics.ts');
  const stack = await startStack('ws://127.0.0.1:1', { MARKET_DATA_MODE: 'simulated' }, undefined, { sandboxSpot: [btc, eth] });
  try {
    const alice = await register(stack);
    const bob = await register(stack);
    const api = new VeltrixApi({ baseUrl: stack.base, tokens: createMemoryTokenStore(alice.token) });
    for (let i = 0; i < 2; i++) {
      for (const [side, user] of [['SELL', alice], ['BUY', bob]] as const) {
        const response = await http(stack, '/v1/exchange/spot/orders', jsonPost({
          clientRequestId: side + i, symbol: eth.symbol, type: 'LIMIT', side,
          limitPrice: '2000', quantity: '0.1', timeInForce: 'GTC',
        }, user.auth));
        assert.equal(response.status, 202);
        await waitFor(async () => (await http(stack, '/v1/exchange/spot/commands/' + response.body.data.sequence,
          { headers: user.auth })).body.data.state === 'PROCESSED', 3000, 'settlement');
      }
    }
    const latest = await api.independentSpotTrades(eth.symbol, 1, null);
    assert.ok(latest.nextCursor);
    const older = await api.independentSpotTrades(eth.symbol, 1, latest.nextCursor);
    assert.equal(older.nextCursor, null);
    assert.notEqual(latest.items[0]?.id, older.items[0]?.id);
    const executions = await api.independentSpotExecutions(1);
    assert.ok(executions.nextCursor);
    assert.equal(executions.items[0]?.side, 'SELL');
    assert.equal(executions.items[0]?.role, 'maker');
    assert.equal(executions.items[0]?.feeAsset, 'USDT');
    assert.equal(executions.items[0]?.fee, '0.2');
    const earlier = await api.independentSpotExecutions(1, executions.nextCursor);
    assert.equal(earlier.nextCursor, null);
    assert.notEqual(earlier.items[0]?.id, executions.items[0]?.id);
    const buyer = new VeltrixApi({ baseUrl: stack.base, tokens: createMemoryTokenStore(bob.token) });
    assert.equal((await buyer.independentSpotExecutions(10)).items[0]?.feeAsset, 'ETH');
    const stranger = await register(stack);
    const strangerApi = new VeltrixApi({ baseUrl: stack.base, tokens: createMemoryTokenStore(stranger.token) });
    assert.deepEqual(await strangerApi.independentSpotExecutions(10), { items: [], nextCursor: null });
    assert.deepEqual(await api.independentSpotTrades(btc.symbol, 1, null), { items: [], nextCursor: null });
    for (const interval of SPOT_CANDLE_INTERVALS) {
      const window = await api.independentSpotCandles(eth.symbol, interval);
      assert.ok(window.candles.length >= 1);
      assert.ok(window.candles.every(c => c.open === '2000'));
      const analytics = spotMarketAnalytics(window);
      assert.equal(analytics?.last, '2000');
      assert.equal(analytics?.volume, '0.2');
      assert.equal(analytics?.changePercent, '0.00');
      assert.equal(analytics?.points.at(-1)?.rsi14, null);
      assert.equal(spotMarketAnalytics(await api.independentSpotCandles(btc.symbol, interval)), null);
    }
    // A newer fill on a different market, with the opposite side and role.
    for (const [side, user] of [['SELL', bob], ['BUY', alice]] as const) {
      const response = await http(stack, '/v1/exchange/spot/orders', jsonPost({
        clientRequestId: 'btc-' + side, symbol: btc.symbol, type: 'LIMIT', side,
        limitPrice: '50000', quantity: '0.001', timeInForce: 'GTC',
      }, user.auth));
      assert.equal(response.status, 202);
      await waitFor(async () => (await http(stack, '/v1/exchange/spot/commands/' + response.body.data.sequence,
        { headers: user.auth })).body.data.state === 'PROCESSED', 3000, 'BTC settlement');
    }
    assert.equal((await api.independentSpotExecutions(1)).items[0]?.symbol, btc.symbol);
    const filter = { symbol: eth.symbol, side: 'SELL', role: 'maker' } as const;
    const filtered = await api.independentSpotExecutions(1, null, undefined, filter);
    assert.deepEqual(filtered, executions);
    const filteredOlder = await api.independentSpotExecutions(1, filtered.nextCursor, undefined, filter);
    assert.deepEqual(filteredOlder, earlier);
    assert.equal((await api.independentSpotExecutions(1, null, undefined, { side: 'BUY', role: 'taker' })).items[0]?.symbol, btc.symbol);
    assert.deepEqual(await api.independentSpotExecutions(10, null, undefined, { symbol: btc.symbol, role: 'maker' }), { items: [], nextCursor: null });
    assert.deepEqual(await strangerApi.independentSpotExecutions(10, null, undefined, filter), { items: [], nextCursor: null });
    assert.equal((await buyer.independentSpotExecutions(10, null, undefined, { symbol: btc.symbol, role: 'maker' })).items[0]?.side, 'SELL');
    const { spotExecutionAnalytics, SPOT_ANALYTICS_LIMIT } = await import(new URL('../../mobile/src/api/spotExecutionAnalytics.ts', import.meta.url).href) as typeof import('../../mobile/src/api/spotExecutionAnalytics.ts');
    const report = spotExecutionAnalytics(await api.independentSpotExecutions(SPOT_ANALYTICS_LIMIT));
    assert.equal(report.count, 3);
    assert.equal(report.hasEarlier, false);
    assert.deepEqual(report.markets.map(m => [m.symbol, m.buy.notional, m.sell.notional, m.maker, m.taker]),
      [['BTCUSDT', '50', '0', 0, 1], ['ETHUSDT', '0', '400', 2, 0]]);
    assert.deepEqual(report.fees, [{ asset: 'BTC', amount: '0.000002' }, { asset: 'USDT', amount: '0.4' }]);
    const marketReport = spotExecutionAnalytics(await api.independentSpotExecutions(SPOT_ANALYTICS_LIMIT, null, undefined, filter));
    assert.equal(marketReport.count, 2);
    assert.deepEqual(marketReport.markets.map(m => m.symbol), [eth.symbol]);
    assert.equal(marketReport.markets[0]?.sell.averagePrice, '2000');
    assert.equal(spotExecutionAnalytics(await strangerApi.independentSpotExecutions(SPOT_ANALYTICS_LIMIT)).count, 0);
    const { spotExecutionActivity, spotTurnoverChart } = await import(new URL('../../mobile/src/api/spotTurnoverChart.ts', import.meta.url).href) as typeof import('../../mobile/src/api/spotTurnoverChart.ts');
    const activity = spotExecutionActivity(await api.independentSpotExecutions(SPOT_ANALYTICS_LIMIT));
    const btcChart = spotTurnoverChart(activity, btc.symbol, 7);
    const ethChart = spotTurnoverChart(activity, eth.symbol, 30);
    assert.equal(btcChart?.total, '50');
    assert.equal(btcChart?.count, 1);
    assert.equal(ethChart?.total, '400');
    assert.equal(ethChart?.count, 2);
    assert.equal(btcChart?.end, ethChart?.end);
    const filteredActivity = spotExecutionActivity(await api.independentSpotExecutions(SPOT_ANALYTICS_LIMIT, null, undefined, filter));
    assert.equal(spotTurnoverChart(filteredActivity, btc.symbol, 7), null);
    assert.equal(spotTurnoverChart(filteredActivity, eth.symbol, 7)?.buy, '0');
    assert.equal(spotTurnoverChart(spotExecutionActivity(await strangerApi.independentSpotExecutions(SPOT_ANALYTICS_LIMIT)), eth.symbol, 7), null);
    const { spotPortfolioValuation } = await import(new URL('../../mobile/src/api/spotPortfolioValuation.ts', import.meta.url).href) as typeof import('../../mobile/src/api/spotPortfolioValuation.ts');
    const valuation = spotPortfolioValuation(await api.independentSpotAccountView(5));
    assert.equal(valuation?.complete, true);
    assert.equal(valuation?.rows.find(row => row.asset === 'ETH')?.value, '1600');
    assert.equal(valuation?.rows.find(row => row.asset === 'BTC')?.value, '50049.9');
    assert.equal(valuation?.rows.find(row => row.asset === 'USDT')?.value, '10349.6');
    assert.equal(valuation?.subtotal, '61999.5');
    const strangerValuation = spotPortfolioValuation(await strangerApi.independentSpotAccountView(5));
    assert.equal(strangerValuation?.subtotal, '62000');
    const { spotPortfolioAllocation } = await import(new URL('../../mobile/src/api/spotPortfolioAllocation.ts', import.meta.url).href) as typeof import('../../mobile/src/api/spotPortfolioAllocation.ts');
    const allocation = spotPortfolioAllocation(valuation!);
    assert.equal(allocation?.subtotal, '61999.5');
    assert.deepEqual(allocation?.segments.map(row => [row.asset, row.value]),
      [['BTC', '50049.9'], ['USDT', '10349.6'], ['ETH', '1600']]);
    assert.equal(allocation?.segments.reduce((sum, row) => sum + row.basisPoints, 0), 10000);
    assert.equal(spotPortfolioAllocation(strangerValuation!)?.subtotal, '62000');




    for (const query of ['symbol=btc', 'side=buy', 'role=both', 'symbol=']) {
      assert.equal((await http(stack, '/v1/exchange/spot/executions?' + query, { headers: alice.auth })).status, 400);
    }
    assert.equal((await http(stack, '/v1/exchange/spot/executions?symbol=UNKNOWN', { headers: alice.auth })).status, 404);
    assert.equal((await http(stack, '/v1/exchange/spot/executions?symbol=BTCUSDT')).status, 401);
  } finally { await stack.app.stop(); }
});

test('mobile depth and spread reflect committed sandbox resting orders on the selected market', { skip: !existsSync(clientUrl) }, async () => {
  const { VeltrixApi, createMemoryTokenStore } = await import(new URL('../../mobile/src/api/client.ts', import.meta.url).href) as typeof import('../../mobile/src/api/client.ts');
  const { spotDepthView } = await import(new URL('../../mobile/src/api/spotDepth.ts', import.meta.url).href) as typeof import('../../mobile/src/api/spotDepth.ts');
  const stack = await startStack('ws://127.0.0.1:1', { MARKET_DATA_MODE: 'simulated' }, undefined, { sandboxSpot: [btc, eth] });
  try {
    const alice = await register(stack);
    const bob = await register(stack);
    const api = new VeltrixApi({ baseUrl: stack.base, tokens: createMemoryTokenStore(alice.token) });
    // More than five distinct resting bid prices and a single distinct ask, without a fill.
    for (const [i, price] of ['99', '98', '97', '96', '95', '94'].entries()) {
      const result = await http(stack, '/v1/exchange/spot/orders', jsonPost({
        clientRequestId: 'depth-buy-' + i, symbol: eth.symbol, type: 'LIMIT', side: 'BUY',
        limitPrice: price, quantity: '0.1', timeInForce: 'GTC',
      }, alice.auth));
      assert.equal(result.status, 202);
    }
    const ask = await http(stack, '/v1/exchange/spot/orders', jsonPost({
      clientRequestId: 'depth-ask', symbol: eth.symbol, type: 'LIMIT', side: 'SELL',
      limitPrice: '101', quantity: '0.2', timeInForce: 'GTC',
    }, bob.auth));
    assert.equal(ask.status, 202);
    const book = await waitFor(async () => {
      const snapshot = await api.independentSpotBook(eth.symbol);
      return snapshot.bids.length === 6 && snapshot.asks.length === 1 ? snapshot : null;
    }, 3000, 'all resting levels');
    const small = spotDepthView(book, 5);
    const large = spotDepthView(book, 10);
    assert.equal(small.bidTotal, '0.5');
    assert.equal(large.bidTotal, '0.6');
    assert.equal(large.askTotal, '0.2');
    assert.deepEqual(large.spread, { absolute: '2', percent: '2.0000' });
    assert.equal(spotDepthView(await api.independentSpotBook(btc.symbol), 10).spread, null);
  } finally { await stack.app.stop(); }
});
