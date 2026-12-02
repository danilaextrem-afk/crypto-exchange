import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ManualClock } from '../src/common/clock.ts';
import { http, jsonPost, register, startStack, TestWsClient } from './e2e-support.ts';
import type { TestUser } from './e2e-support.ts';

const instrument = { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', tickSize: '0.01', quantityStep: '0.001', minNotional: '1' };
const market = '/v1/exchange/markets/BTCUSDT';
const orders = '/v1/exchange/spot/orders';
const subscribe = { op: 'subscribe', channel: 'spot_market', symbol: 'BTCUSDT' };

test('independent history, exact candles and WebSocket follow the same committed executions', async (t) => {
  const start = Date.UTC(2026, 11, 2, 12, 0);
  const clock = new ManualClock(start);
  const stack = await startStack('ws://127.0.0.1:1', { MARKET_DATA_MODE: 'simulated' }, undefined, { clock, sandboxSpot: instrument });
  t.after(() => stack.app.stop());
  const seller = await register(stack);
  const buyer = await register(stack);
  const place = async (user: TestUser, side: 'BUY' | 'SELL', limitPrice: string, quantity: string, clientRequestId: string) => {
    const response = await http(stack, orders, jsonPost({
      clientRequestId, symbol: 'BTCUSDT', type: 'LIMIT', side, limitPrice, quantity, timeInForce: 'GTC',
    }, user.auth));
    assert.equal(response.status, 202);
  };
  const ws = await TestWsClient.connect(stack.wsUrl);
  ws.send(subscribe);
  assert.deepEqual((await ws.next('spot_market_snapshot')).data, {
    symbol: 'BTCUSDT', sequence: '0', bids: [], asks: [], serverTime: start,
  });
  assert.deepEqual((await http(stack, market + '/trades')).body.data, { items: [], nextCursor: null });
  assert.deepEqual((await http(stack, market + '/candles?limit=1')).body.data.candles, []);
  assert.equal((await http(stack, market + '/trades?before=9223372036854775808')).status, 400);
  assert.equal((await http(stack, market + '/candles?interval=2m')).status, 400);
  assert.equal((await http(stack, market + '/candles?before=' + (start + 1))).status, 400);
  assert.equal((await http(stack, '/v1/exchange/markets/ETHUSDT/trades')).status, 404);

  await place(seller, 'SELL', '10.01', '0.201', 'sell-one');
  await place(seller, 'SELL', '11.01', '0.302', 'sell-two');
  await place(buyer, 'BUY', '12', '0.503', 'buy-one');
  assert.deepEqual((await http(stack, market + '/trades')).body.data.items, []);
  clock.advance(150);
  const bookNotice = await ws.next('spot_market_event', 0, 3_000, (event) => event.data.sequence === '5');
  assert.deepEqual(bookNotice, { type: 'spot_market_event', previousSequence: '4', data: { kind: 'book', symbol: 'BTCUSDT', sequence: '5' } });
  assert.deepEqual((await ws.next('spot_market_book')).data, (await http(stack, market + '/book')).body.data);

  const first = await http(stack, market + '/trades?limit=1');
  const second = await http(stack, market + '/trades?limit=1&before=' + first.body.data.nextCursor);
  assert.deepEqual(first.body.data, { items: [{
    id: '2', sequence: '4', symbol: 'BTCUSDT', price: '11.01', quantity: '0.302', takerSide: 'BUY', executedAt: start + 100,
  }], nextCursor: '4' });
  assert.deepEqual(second.body.data, { items: [{
    id: '1', sequence: '3', symbol: 'BTCUSDT', price: '10.01', quantity: '0.201', takerSide: 'BUY', executedAt: start + 100,
  }], nextCursor: null });
  const executions = '/v1/exchange/spot/executions?limit=1';
  const firstExecution = await http(stack, executions, { headers: buyer.auth });
  assert.equal(firstExecution.body.data.nextCursor, '2');
  assert.equal(firstExecution.body.data.items[0].fee, '0.000604');
  const secondExecution = await http(stack, executions + '&before=2', { headers: buyer.auth });
  assert.equal(secondExecution.body.data.nextCursor, null);
  assert.equal(secondExecution.body.data.items[0].fee, '0.000402');
  assert.deepEqual(ws.messages.filter((m) => m.type === 'spot_market_event').map((m) => [m.previousSequence, m.data.sequence]),
    [['0', '1'], ['1', '2'], ['2', '3'], ['3', '4'], ['4', '5']]);
  assert.deepEqual((await ws.next('spot_market_event', 0, 3_000, (event) => event.data.sequence === '4')).data,
    { kind: 'trade', ...first.body.data.items[0] });

  ws.close();
  clock.advance(120_000);
  const recoveringClient = await TestWsClient.connect(stack.wsUrl);
  recoveringClient.send(subscribe);
  assert.equal((await recoveringClient.next('spot_market_snapshot')).data.sequence, '5');
  await place(seller, 'SELL', '10.03', '0.102', 'sell-three');
  await place(buyer, 'BUY', '10.03', '0.102', 'buy-two');
  clock.advance(50);
  // Simulate a missing book event before the next broadcast, without altering a trade.
  stack.app.db.run('DELETE FROM exchange_spot_outbox WHERE symbol = ? AND seq = ?', 'BTCUSDT', 6);
  clock.advance(50);
  assert.equal((await recoveringClient.next('error')).code, 'MARKET_DATA_UNAVAILABLE');
  recoveringClient.send(subscribe);
  const recovered = await recoveringClient.next('spot_market_snapshot', 0, 3_000, (snapshot) => snapshot.data.sequence === '8');
  assert.deepEqual(recovered.data.asks, []);
  const candles = await http(stack, market + '/candles?interval=1m&limit=3');
  assert.deepEqual(candles.body.data, {
    symbol: 'BTCUSDT', interval: '1m', from: start, until: start + 180_000, candles: [
      { openTime: start, open: '10.01', high: '11.01', low: '10.01', close: '11.01', volume: '0.503' },
      { openTime: start + 120_000, open: '10.03', high: '10.03', low: '10.03', close: '10.03', volume: '0.102' },
    ],
  });
  const prior = await http(stack, market + '/candles?limit=1&before=' + (start + 60_000));
  assert.deepEqual(prior.body.data.candles, candles.body.data.candles.slice(0, 1));
  assert.equal((await http(stack, market + '/candles?interval=1w&limit=1')).body.data.candles[0].openTime, Date.UTC(2026, 10, 30));

  const fresh = await TestWsClient.connect(stack.wsUrl);
  fresh.send(subscribe);
  assert.deepEqual((await fresh.next('spot_market_snapshot')).data, (await http(stack, market + '/book')).body.data);
  fresh.send({ ...subscribe, op: 'unsubscribe' });
  assert.equal((await fresh.next('unsubscribed')).channel, 'spot_market');
  fresh.close();
  recoveringClient.close();
});

test('normal server refuses the independent WebSocket subscription', async (t) => {
  const stack = await startStack('ws://127.0.0.1:1', { MARKET_DATA_MODE: 'simulated' });
  t.after(() => stack.app.stop());
  const ws = await TestWsClient.connect(stack.wsUrl);
  ws.send(subscribe);
  assert.equal((await ws.next('error')).code, 'FEATURE_DISABLED');
  ws.close();
});
