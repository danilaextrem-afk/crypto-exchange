/**
 * Phase 5 M2 over HTTP: limit orders, the open-orders list, cancel, access rules.
 * Real server, real SQLite, local Bybit imitation (static book: bid 60000, ask 60000.5).
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import type { Stack } from './e2e-support.ts';
import { http, jsonPost, register, startStack, waitLive } from './e2e-support.ts';

let fake: FakeBybitServer;
let stack: Stack;

before(async () => {
  fake = new FakeBybitServer({ deltaIntervalMs: 50 });
  stack = await startStack(await fake.start());
  await waitLive(stack);
});

after(async () => {
  await stack.app.stop();
  await fake.stop();
});

const limitBody = (id: string, side: 'BUY' | 'SELL', quantity: string, limitPrice: string) => ({ clientOrderId: id, symbol: 'BTCUSDT', side, type: 'LIMIT', quantity, limitPrice });

describe('Phase 5: limit orders over HTTP', () => {
  it('place → listed as open with funds locked → cancel → funds back, history keeps it', async () => {
    const user = await register(stack);
    const placed = await http(stack, '/v1/demo/orders', jsonPost(limitBody('http-lim-001', 'BUY', '0.001', '59000'), user.auth));
    assert.equal(placed.status, 201);
    assert.equal(placed.body.mode, 'DEMO');
    const order = placed.body.data.order;
    assert.equal(order.status, 'NEW');
    assert.equal(order.lockedAmount, '59.059');
    assert.deepEqual(placed.body.data.balances[0], { asset: 'USDT', free: '9940.941', locked: '59.059' });

    const open = await http(stack, '/v1/demo/orders?open=true', { headers: user.auth });
    assert.deepEqual(open.body.data.items.map((o: { orderId: string }) => o.orderId), [order.orderId]);
    assert.equal(open.body.data.nextCursor, null);
    const portfolio = (await http(stack, '/v1/portfolio', { headers: user.auth })).body.data;
    assert.equal(portfolio.cash, '10000', 'reserved money is still the account\'s money');
    assert.equal(portfolio.cashLocked, '59.059');

    const cancel = await http(stack, `/v1/demo/orders/${order.orderId}/cancel`, { method: 'POST', headers: user.auth });
    assert.equal(cancel.status, 200);
    assert.equal(cancel.body.data.order.status, 'CANCELLED');
    assert.deepEqual(cancel.body.data.balances[0], { asset: 'USDT', free: '10000', locked: '0' });
    assert.equal((await http(stack, '/v1/demo/orders?open=true', { headers: user.auth })).body.data.items.length, 0);
    const history = (await http(stack, '/v1/demo/orders', { headers: user.auth })).body.data.items;
    assert.equal(history[0].status, 'CANCELLED');
  });

  it('a marketable limit fills at once at the VeltriX price, not at the (worse) limit', async () => {
    const user = await register(stack);
    const res = await http(stack, '/v1/demo/orders', jsonPost(limitBody('http-lim-002', 'BUY', '0.001', '61000'), user.auth));
    assert.equal(res.status, 201);
    assert.equal(res.body.data.order.status, 'FILLED');
    assert.equal(res.body.data.order.averagePrice, '60060.51');
    assert.equal(res.body.data.balances[0].locked, '0', 'unused reservation returned');
  });

  it('validation and access: price errors, bad fields, someone else\'s order, no session', async () => {
    const a = await register(stack);
    const b = await register(stack);
    const err = async (body: unknown) => (await http(stack, '/v1/demo/orders', jsonPost(body, a.auth))).body.error.code;
    assert.equal(await err({ ...limitBody('http-val-001', 'BUY', '0.001', '59000'), limitPrice: 59000 }), 'INVALID_PRICE');
    assert.equal(await err({ clientOrderId: 'http-val-002', side: 'BUY', type: 'LIMIT', quantity: '0.001' }), 'INVALID_PRICE');
    assert.equal(await err({ clientOrderId: 'http-val-003', side: 'BUY', type: 'MARKET', quantity: '0.001', limitPrice: '1' }), 'INVALID_REQUEST');
    assert.equal(await err({ clientOrderId: 'http-val-004', side: 'BUY', type: 'STOP', quantity: '0.001' }), 'INVALID_REQUEST');
    assert.equal(await err(limitBody('http-val-005', 'BUY', '0.001', '100')), 'INVALID_PRICE');
    assert.equal((await http(stack, '/v1/demo/orders?open=yes', { headers: a.auth })).status, 400);

    const order = (await http(stack, '/v1/demo/orders', jsonPost(limitBody('http-acc-001', 'BUY', '0.001', '59000'), a.auth))).body.data.order;
    assert.equal((await http(stack, `/v1/demo/orders/${order.orderId}/cancel`, { method: 'POST', headers: b.auth })).status, 404);
    assert.equal((await http(stack, '/v1/demo/orders?open=true', { headers: b.auth })).body.data.items.length, 0);
    assert.equal((await http(stack, `/v1/demo/orders/${order.orderId}/cancel`, { method: 'POST' })).status, 401);
    assert.equal((await http(stack, '/v1/demo/orders/not-an-id/cancel', { method: 'POST', headers: a.auth })).status, 404);
    const filled = (await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: 'http-acc-002', side: 'BUY', quantity: '0.001' }, a.auth))).body.data.order;
    const notOpen = await http(stack, `/v1/demo/orders/${filled.orderId}/cancel`, { method: 'POST', headers: a.auth });
    assert.equal(notOpen.status, 409);
    assert.equal(notOpen.body.error.code, 'ORDER_NOT_OPEN');
  });

  it('the background matcher runs on the server timer and leaves non-marketable orders alone', async () => {
    const user = await register(stack);
    const order = (await http(stack, '/v1/demo/orders', jsonPost(limitBody('http-tmr-001', 'SELL', '0.001', '60100'), user.auth))).body;
    assert.equal(order.data.order.status, 'REJECTED', 'no coins to sell: rejected, nothing reserved');
    await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: 'http-tmr-002', side: 'BUY', quantity: '0.002' }, user.auth));
    const sell = (await http(stack, '/v1/demo/orders', jsonPost(limitBody('http-tmr-003', 'SELL', '0.001', '60100'), user.auth))).body.data.order;
    assert.equal(sell.status, 'NEW');
    await new Promise((resolve) => setTimeout(resolve, 1_300)); // more than DEMO_LIMIT_CHECK_MS
    const still = (await http(stack, `/v1/demo/orders/${sell.orderId}`, { headers: user.auth })).body.data.order;
    assert.equal(still.status, 'NEW', 'VeltriX bid 59940 < 60100: waits');
    assert.equal(still.lockedAmount, '0.001');
  });
});
