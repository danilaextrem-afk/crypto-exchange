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

describe('Phase 11: performance and journal over HTTP', () => {
  it('performance: a real round trip gives one loss with the exact fees; journal: annotate, filter by tag, export CSV; owner only', async () => {
    const user = await withBtc();
    const sell = await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: 'http-perf-sell', symbol: 'BTCUSDT', side: 'SELL', quantity: '0.01' }, user.auth));
    assert.equal(sell.body.data.order.status, 'FILLED');
    const perf = (await http(stack, '/v1/portfolio/performance', { headers: user.auth })).body;
    assert.equal(perf.mode, 'DEMO');
    const t = perf.data.totals;
    // buy 0.01 @ 60060.51 (fee 0.6006051), sell 0.01 @ 59940 (fee 0.5994): 599.4 − 0.5994 − 601.2057051
    assert.deepEqual([t.orders, t.wins, t.losses, t.winRatePercent, t.fees, t.realizedPnl], [2, 0, 1, '0', '1.2000051', '-2.4051051']);
    assert.equal(perf.data.pairs[0].symbol, 'BTCUSDT');
    assert.equal(perf.data.payoutsSupported, false);

    const list = (await http(stack, '/v1/journal', { headers: user.auth })).body.data.items;
    assert.equal(list.length, 2);
    const sold = list.find((e: { side: string }) => e.side === 'SELL');
    assert.equal(sold.realizedPnl, '-2.4051051');
    const patched = await http(stack, `/v1/journal/${sold.orderId}`, { method: 'PATCH', headers: { ...user.auth, 'content-type': 'application/json' }, body: JSON.stringify({ tags: ['Новости'], exitReason: 'стоп по плану' }) });
    assert.equal(patched.status, 200);
    assert.deepEqual(patched.body.data.entry.tags, ['новости']);
    assert.equal((await http(stack, '/v1/journal?tag=новости', { headers: user.auth })).body.data.items.length, 1);
    const stats = (await http(stack, '/v1/journal/stats', { headers: user.auth })).body.data;
    assert.deepEqual([stats.byTag[0].tag, stats.byTag[0].losses, stats.annotated], ['новости', 1, 1]);

    const csv = await fetch(`${stack.base}/v1/journal/export`, { headers: user.auth });
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get('content-type') ?? '', /^text\/csv/);
    const text = await csv.text();
    assert.equal(text.trim().split('\n').length, 3);
    assert.ok(text.includes('стоп по плану'));

    const stranger = await register(stack);
    assert.equal((await http(stack, `/v1/journal/${sold.orderId}`, { method: 'PATCH', headers: { ...stranger.auth, 'content-type': 'application/json' }, body: '{"note":"x"}' })).status, 404);
    assert.equal((await http(stack, '/v1/journal', { headers: stranger.auth })).body.data.items.length, 0);
    assert.equal((await fetch(`${stack.base}/v1/journal/export`)).status, 401);
    const bad = await http(stack, `/v1/journal/${sold.orderId}`, { method: 'PATCH', headers: { ...user.auth, 'content-type': 'application/json' }, body: JSON.stringify({ realizedPnl: '1000' }) });
    assert.equal(bad.status, 400);
  });
});
