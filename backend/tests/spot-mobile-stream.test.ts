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
