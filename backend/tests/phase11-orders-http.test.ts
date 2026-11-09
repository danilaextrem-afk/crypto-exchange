/**
 * Phase 11 over HTTP: conditional orders and OCO through the real server (real SQLite, local Bybit
 * imitation with a static book: VeltriX bid 59940, ask 60060.51). The trigger itself is covered by
 * tests/phase11-orders.test.ts, where the test moves the book.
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

async function withBtc() {
  const user = await register(stack);
  const buy = await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: `buy-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, symbol: 'BTCUSDT', side: 'BUY', quantity: '0.01' }, user.auth));
  assert.equal(buy.body.data.order.status, 'FILLED');
  return user;
}

describe('Phase 11: conditional orders and OCO over HTTP', () => {
  it('Stop Loss: placed, listed as open and waiting, cancel returns the BTC', async () => {
    const user = await withBtc();
    const res = await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: 'http-sl-0001', symbol: 'BTCUSDT', side: 'SELL', type: 'STOP_MARKET', quantity: '0.01', stopPrice: '59000' }, user.auth));
    assert.equal(res.status, 201);
    const o = res.body.data.order;
    assert.deepEqual([o.type, o.status, o.triggered, o.trigger, o.stopPrice, o.limitPrice, o.lockedAsset, o.lockedAmount], ['STOP_MARKET', 'NEW', false, 'DOWN', '59000', '58410', 'BTC', '0.01']);
    const open = (await http(stack, '/v1/demo/orders?open=true', { headers: user.auth })).body.data.items;
    assert.deepEqual(open.map((x: { orderId: string }) => x.orderId), [o.orderId]);
    const cancel = await http(stack, `/v1/demo/orders/${o.orderId}/cancel`, { method: 'POST', headers: user.auth });
    assert.equal(cancel.body.data.order.status, 'CANCELLED');
    assert.equal(cancel.body.data.balances.find((b: { asset: string }) => b.asset === 'BTC').locked, '0');
  });

  it('validation: a stop on the wrong side, a missing stop, a limit on STOP_MARKET and unknown types are refused with clear codes', async () => {
    const user = await withBtc();
    const post = (body: Record<string, unknown>) => http(stack, '/v1/demo/orders', jsonPost({ symbol: 'BTCUSDT', side: 'SELL', quantity: '0.01', ...body }, user.auth));
    const wrong = await post({ clientOrderId: 'http-val-001', type: 'STOP_MARKET', stopPrice: '61000' });
    assert.deepEqual([wrong.status, wrong.body.error.code, wrong.body.error.details.current], [400, 'INVALID_PRICE', '59940']);
    assert.equal((await post({ clientOrderId: 'http-val-002', type: 'TAKE_PROFIT' })).body.error.code, 'INVALID_PRICE');
    assert.equal((await post({ clientOrderId: 'http-val-003', type: 'STOP_MARKET', stopPrice: '59000', limitPrice: '58000' })).body.error.code, 'INVALID_REQUEST');
    assert.equal((await post({ clientOrderId: 'http-val-004', type: 'TRAILING', stopPrice: '59000' })).body.error.code, 'INVALID_REQUEST');
    assert.equal((await post({ clientOrderId: 'http-val-005', type: 'STOP_MARKET', stopPrice: '59000.001' })).body.error.code, 'INVALID_PRICE');
    assert.equal((await http(stack, '/v1/demo/orders?open=true', { headers: user.auth })).body.data.items.length, 0, 'nothing was stored');
  });

  it('OCO: two legs, one reservation, cancel one → both cancelled; another user can not see or cancel them', async () => {
    const user = await withBtc();
    const res = await http(stack, '/v1/demo/orders/oco', jsonPost({ clientOrderId: 'http-oco-001', symbol: 'BTCUSDT', side: 'SELL', quantity: '0.01', limitPrice: '61000', stopPrice: '59000' }, user.auth));
    assert.equal(res.status, 201);
    const [lim, stop] = res.body.data.orders;
    assert.equal(lim.ocoGroupId, res.body.data.ocoGroupId);
    assert.deepEqual([lim.type, stop.type, lim.lockedAmount, stop.lockedAmount], ['LIMIT', 'STOP_MARKET', '0.01', '0']);
    assert.equal(res.body.data.balances.find((b: { asset: string }) => b.asset === 'BTC').locked, '0.01');
    const stranger = await register(stack);
    assert.equal((await http(stack, `/v1/demo/orders/${stop.orderId}/cancel`, { method: 'POST', headers: stranger.auth })).status, 404);
    assert.equal((await http(stack, `/v1/demo/orders/${lim.orderId}`, { headers: stranger.auth })).status, 404);
    await http(stack, `/v1/demo/orders/${stop.orderId}/cancel`, { method: 'POST', headers: user.auth });
    const both = await Promise.all([lim, stop].map(async (o: { orderId: string }) => (await http(stack, `/v1/demo/orders/${o.orderId}`, { headers: user.auth })).body.data.order.status));
    assert.deepEqual(both, ['CANCELLED', 'CANCELLED']);
    const bad = await http(stack, '/v1/demo/orders/oco', jsonPost({ clientOrderId: 'http-oco-002', symbol: 'BTCUSDT', side: 'SELL', quantity: '0.01', limitPrice: '59000', stopPrice: '61000' }, user.auth));
    assert.equal(bad.body.error.code, 'INVALID_PRICE');
    assert.equal((await http(stack, '/v1/demo/orders/oco', jsonPost({ clientOrderId: 'http-oco-003', symbol: 'BTCUSDT', side: 'SELL', quantity: '0.01', limitPrice: '61000' }, user.auth))).body.error.code, 'INVALID_PRICE');
    assert.equal((await http(stack, '/v1/demo/orders/oco', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })).status, 401);
  });
});
