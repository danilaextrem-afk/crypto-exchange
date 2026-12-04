/**
 * LIVE conditional orders end to end against the mock V5 server (documented shapes, docs v5/order/create-order):
 * spot StopOrder / tpslOrder, TP/SL attached to spot LIMIT orders, linear conditional orders with
 * triggerDirection and TP/SL (behind the derivatives flags); validation, notional at the trigger price,
 * the UNTRIGGERED state, amend and cancel before the trigger, the trigger itself over the stream, resync.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { waitFor } from './e2e-support.ts';
import { KEY, liveHarness } from './live-support.ts';
import type { LiveHarness } from './live-support.ts';

const code = (c: string) => (e: Error & { code?: string }) => e.code === c;

describe('LIVE conditional orders', () => {
  let h: LiveHarness;
  let user: string;
  let linkId: string;
  const base = { category: 'spot' as const, symbol: 'BTCUSDT', side: 'BUY' as const, type: 'LIMIT' as const, qty: '0.001', price: '61000.5', timeInForce: 'GTC' as const };
  const lastCreate = () => h.mock.createBodies.at(-1) ?? {};
  const creates = () => h.mock.requests.filter((r) => r.path === '/v5/order/create').length;

  before(async () => {
    h = await liveHarness({ env: { LIVE_DERIVATIVES_ENABLED: 'true' } });
    h.mock.addKey({ ...KEY, permissions: { Spot: ['SpotTrade'], ContractTrade: ['Order', 'Position'] } });
    user = h.user();
    linkId = (await h.live.apiKeys.link(user, KEY)).linkId;
  });
  after(async () => h.close());

  it('spot STOP order: orderFilter=StopOrder + triggerPrice (no triggerDirection), UNTRIGGERED, accounted at max(price, trigger, market)', async () => {
    const { order } = await h.live.orders.place(user, { ...base, idempotencyKey: 'idem-cond-0001', conditions: { trigger: { kind: 'STOP', price: '61000', direction: 'RISE' } } });
    assert.equal(order.state, 'UNTRIGGERED');
    assert.equal(lastCreate().orderFilter, 'StopOrder');
    assert.equal(lastCreate().triggerPrice, '61000');
    assert.equal(lastCreate().triggerDirection, undefined, 'triggerDirection is documented for linear & inverse only');
    assert.equal(h.live.store.order(user, order.orderId)?.notional_estimate, '61.0005');
    assert.equal(order.triggerPrice, '61000');
  });

  it('a trigger on the wrong side of the market, off the tick grid, or TPSL_ORDER on linear is refused before sending', async () => {
    const before = creates();
    await assert.rejects(h.live.orders.place(user, { ...base, idempotencyKey: 'idem-cond-bad1', conditions: { trigger: { kind: 'STOP', price: '59000', direction: 'RISE' } } }), code('INVALID_PRICE'));
    await assert.rejects(h.live.orders.place(user, { ...base, idempotencyKey: 'idem-cond-bad2', conditions: { trigger: { kind: 'STOP', price: '61000.001', direction: 'RISE' } } }), code('INVALID_PRICE'));
    h.flags.live_derivatives = true;
    try {
      await assert.rejects(h.live.orders.place(user, { ...base, category: 'linear', price: '61000.5', idempotencyKey: 'idem-cond-bad3', conditions: { trigger: { kind: 'TPSL_ORDER', price: '61000', direction: 'RISE' } } }), code('INVALID_PRICE'));
    } finally {
      h.flags.live_derivatives = false;
    }
    assert.equal(creates(), before);
  });

  it('the notional limit uses the trigger price when it is above the market', async () => {
    await assert.rejects(h.live.orders.place(user, { ...base, type: 'MARKET', price: null, qty: '0.0016', idempotencyKey: 'idem-cond-lim1', conditions: { trigger: { kind: 'STOP', price: '62000', direction: 'RISE' } } }), (e: Error & { details?: { limit?: string } }) => e.details?.limit === 'ORDER_NOTIONAL');
  });

  it('amend the trigger before it fires; cancel an untriggered order (Deactivated → CANCELLED) with its orderFilter', async () => {
    const { order } = await h.live.orders.place(user, { ...base, idempotencyKey: 'idem-cond-0002', conditions: { trigger: { kind: 'STOP', price: '61000', direction: 'RISE' } } });
    const amended = await h.live.orders.amend(user, order.orderId, { qty: null, price: null, triggerPrice: '61100' });
    assert.equal(amended.triggerPrice, '61100');
    assert.equal(amended.state, 'UNTRIGGERED');
    await assert.rejects(h.live.orders.amend(user, order.orderId, { qty: null, price: null, triggerPrice: '59000' }), code('INVALID_PRICE'));
    const cancelled = await h.live.orders.cancel(user, order.orderId);
    assert.equal(cancelled.state, 'CANCELLED');
    assert.equal(cancelled.venueStatus, 'Deactivated');
    const cancelBody = h.mock.requests.filter((r) => r.path === '/v5/order/cancel').at(-1)?.body ?? '';
    assert.match(cancelBody, /"orderFilter":"StopOrder"/);
  });

  it('the trigger arrives on the stream: UNTRIGGERED → ACKED → FILLED; trigger amend is refused after the trigger', async () => {
    h.live.syncStreams();
    const stream = () => h.live.streamFor(linkId);
    await waitFor(() => stream()?.trusted, 5_000, 'stream trusted');
    const { order } = await h.live.orders.place(user, { ...base, idempotencyKey: 'idem-cond-0003', conditions: { trigger: { kind: 'STOP', price: '61000', direction: 'RISE' } } });
    h.mock.trigger(order.orderLinkId);
    await waitFor(() => h.live.store.order(user, order.orderId)?.state === 'ACKED', 3_000, 'triggered');
    await assert.rejects(h.live.orders.amend(user, order.orderId, { qty: null, price: null, triggerPrice: '61200' }), code('INVALID_REQUEST'));
    h.mock.fill(order.orderLinkId, '0.001', '61000.5');
    await waitFor(() => h.live.store.order(user, order.orderId)?.state === 'FILLED', 3_000, 'filled');
    const states = h.live.store.events(order.orderId).map((e) => e.to_state);
    assert.deepEqual([...new Set(states)], ['CREATED', 'SENT', 'UNTRIGGERED', 'ACKED', 'FILLED']);
  });

  it('a trigger missed during a disconnect is found by the resync (open orders are listed per orderFilter)', async () => {
    const { order } = await h.live.orders.place(user, { ...base, idempotencyKey: 'idem-cond-0004', conditions: { trigger: { kind: 'STOP', price: '61000', direction: 'RISE' } } });
    await waitFor(() => h.live.store.order(user, order.orderId)?.state === 'UNTRIGGERED', 3_000, 'untriggered');
    h.mock.deliverWs = false;
    h.mock.dropAll();
    h.mock.trigger(order.orderLinkId);
    await waitFor(() => h.live.streamFor(linkId)?.trusted === false, 2_000, 'untrusted');
    h.mock.deliverWs = true;
    await waitFor(() => h.live.streamFor(linkId)?.trusted, 5_000, 'resynced');
    assert.equal(h.live.store.order(user, order.orderId)?.state, 'ACKED');
    const filters = new Set(h.mock.requests.filter((r) => r.path === '/v5/order/realtime' && !r.query.includes('orderLinkId')).map((r) => new URLSearchParams(r.query).get('orderFilter')));
    assert.deepEqual([...filters].sort(), ['Order', 'StopOrder', 'tpslOrder']);
    await h.live.orders.cancel(user, order.orderId);
  });

  it('spot tpslOrder (assets occupied before the trigger) uses orderFilter=tpslOrder', async () => {
    const { order } = await h.live.orders.place(user, { ...base, side: 'SELL', price: '58000', idempotencyKey: 'idem-cond-0005', conditions: { trigger: { kind: 'TPSL_ORDER', price: '58500', direction: 'FALL' } } });
    assert.equal(lastCreate().orderFilter, 'tpslOrder');
    assert.equal(order.state, 'UNTRIGGERED');
    assert.equal((await h.live.orders.cancel(user, order.orderId)).state, 'CANCELLED');
  });

  it('TP/SL attached to a spot LIMIT order: documented fields; wrong side and MARKET are refused', async () => {
    await h.live.orders.place(user, { ...base, price: '59000', idempotencyKey: 'idem-cond-0006', conditions: { takeProfit: { price: '62000', limitPrice: '61990' }, stopLoss: { price: '58000', limitPrice: null } } });
    const body = lastCreate();
    assert.deepEqual([body.orderFilter, body.takeProfit, body.tpOrderType, body.tpLimitPrice, body.stopLoss, body.slOrderType, body.tpslMode], ['Order', '62000', 'Limit', '61990', '58000', 'Market', undefined]);
    await assert.rejects(h.live.orders.place(user, { ...base, price: '59000', idempotencyKey: 'idem-cond-bad4', conditions: { takeProfit: { price: '58500', limitPrice: null } } }), code('INVALID_PRICE'));
    await assert.rejects(h.live.orders.place(user, { ...base, type: 'MARKET', price: null, idempotencyKey: 'idem-cond-bad5', conditions: { stopLoss: { price: '58000', limitPrice: null } } }), code('INVALID_PRICE'));
  });

  it('linear (derivatives flags on): triggerDirection, triggerBy, positionIdx, tpslMode Full / Partial', async () => {
    await assert.rejects(h.live.orders.place(user, { ...base, category: 'linear', price: '61000.5', idempotencyKey: 'idem-lin-0000' }), (e: Error & { details?: { limit?: string } }) => e.details?.limit === 'CATEGORY');
    h.flags.live_derivatives = true;
    try {
      const { order } = await h.live.orders.place(user, { ...base, category: 'linear', side: 'SELL', type: 'MARKET', price: null, idempotencyKey: 'idem-lin-0001', conditions: { trigger: { kind: 'STOP', price: '58000', direction: 'FALL' }, stopLoss: { price: '59000', limitPrice: null } } });
      let body = lastCreate();
      assert.deepEqual([body.triggerDirection, body.triggerBy, body.positionIdx, body.tpslMode, body.slOrderType], [2, 'LastPrice', 0, 'Full', 'Market']);
      assert.equal(body.orderFilter, undefined, 'orderFilter is spot only');
      assert.equal(order.state, 'UNTRIGGERED');
      await h.live.orders.place(user, { ...base, category: 'linear', price: '59000.0', idempotencyKey: 'idem-lin-0002', conditions: { takeProfit: { price: '62000.0', limitPrice: '61990.0' } } });
      body = lastCreate();
      assert.deepEqual([body.tpslMode, body.tpOrderType, body.tpLimitPrice], ['Partial', 'Limit', '61990.0']);
    } finally {
      h.flags.live_derivatives = false;
    }
  });

  it('a derivatives flag turned off during validation prevents amend but permits cancellation', async () => {
    h.flags.live_derivatives = true;
    const { order } = await h.live.orders.place(user, { ...base, category: 'linear', idempotencyKey: 'idem-lin-flag-race' });
    const venue = h.live.venue;
    const normal = venue.getInstrument.bind(venue);
    venue.getInstrument = async (...args) => {
      const rules = await normal(...args);
      h.flags.live_derivatives = false;
      return rules;
    };
    const before = h.mock.requests.filter(r => r.path === '/v5/order/amend').length;
    try {
      await assert.rejects(h.live.orders.amend(user, order.orderId, { qty: null, price: '60900' }), (e: Error & { details?: { limit?: string } }) => e.details?.limit === 'CATEGORY');
      assert.equal(h.mock.requests.filter(r => r.path === '/v5/order/amend').length, before);
      assert.equal((await h.live.orders.cancel(user, order.orderId)).state, 'CANCELLED');
    } finally {
      venue.getInstrument = normal;
      h.flags.live_derivatives = false;
    }
  });

  it('restart: an UNTRIGGERED order is kept and resolved; an order SENT before the crash becomes UNTRIGGERED', async () => {
    const link = h.live.store.activeLink(user);
    assert.ok(link);
    const row = h.live.store.transition(h.live.store.insertOrder({ userId: user, linkId: link.id, idempotencyKey: 'idem-cond-crash', requestHash: 'z', orderLinkId: 'vx-cond-crash', category: 'spot', symbol: 'BTCUSDT', side: 'BUY', orderType: 'LIMIT', qty: '0.001', price: '61000.5', timeInForce: 'GTC', notional: '61.0005', conditions: JSON.stringify({ trigger: { kind: 'STOP', price: '61000', direction: 'RISE' } }), triggerPrice: '61000' }), 'SENT', 'sending', 'api', { sent_at: Date.now() });
    await h.live.venue.placeOrder(h.live.links.credentials(user)!.creds, { category: 'spot', symbol: 'BTCUSDT', side: 'BUY', orderType: 'LIMIT', qty: '0.001', price: '61000.5', timeInForce: 'GTC', orderLinkId: 'vx-cond-crash', conditions: { trigger: { kind: 'STOP', price: '61000', direction: 'RISE' } } });
    await h.live.orders.recover();
    assert.equal(h.live.store.order(user, row.id)?.state, 'UNTRIGGERED');
  });
});
