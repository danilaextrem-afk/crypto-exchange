/** Risk accounting must use observed trade value, not just the original estimate. */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { KEY, liveHarness } from './live-support.ts';
import type { LiveHarness } from './live-support.ts';
import type { VenueExecution } from '../src/live-trading/types.ts';

const KEY_B = { apiKey: 'SECONDKEY1234567', apiSecret: 'SECONDSECRET1234567890' };
const limit = (l: string) => (e: Error & { details?: { limit?: string } }) => e.details?.limit === l;
const day = () => Math.floor(Date.now() / 86_400_000) * 86_400_000;

describe('LIVE realized execution exposure', () => {
  let h: LiveHarness;
  let a: string;
  let b: string;
  const place = (user: string, key: string, qty = '0.001') => h.live.orders.place(user, {
    idempotencyKey: key, category: 'spot', symbol: 'BTCUSDT', side: 'SELL', type: 'LIMIT', qty, price: '50000', timeInForce: 'GTC',
  });
  const calls = (path: string) => h.mock.requests.filter(r => r.path === path).length;
  const link = () => h.live.store.activeLink(a)!.id;
  const execution = (orderId: string, id: string, qty: string, value: string, type = 'Trade'): VenueExecution => {
    const row = h.live.store.order(a, orderId)!;
    return { execId: id, venueOrderId: row.venue_order_id!, orderLinkId: row.order_link_id,
      category: 'spot', symbol: 'BTCUSDT', side: 'SELL', execPrice: '120000', execQty: qty,
      execValue: value, execFee: '0', feeCurrency: 'USDT', execType: type, execTime: Date.now(), isMaker: true };
  };
  beforeEach(async () => {
    h = await liveHarness({ env: { LIVE_MAX_ORDER_NOTIONAL: '100', LIVE_MAX_DAILY_NOTIONAL_PER_USER: '150', LIVE_MAX_DAILY_NOTIONAL_GLOBAL: '150' } });
    h.mock.addKey(KEY); h.mock.addKey(KEY_B);
    a = h.user(); b = h.user();
    await h.live.apiKeys.link(a, KEY); await h.live.apiKeys.link(b, KEY_B);
  });
  afterEach(async () => h.close());

  it('cumulative execution value alone raises both daily caps before the trade feed arrives', async () => {
    const { order } = await place(a, 'exec-floor-001');
    h.mock.fill(order.orderLinkId, '0.0008', '120000');
    const vo = await h.live.venue.getOrderStatus(h.live.links.credentials(a)!.creds, { category: 'spot', symbol: 'BTCUSDT', orderLinkId: order.orderLinkId });
    assert.ok(vo);
    h.live.orders.applyVenueOrder(vo, 'venue_rest', link());
    assert.equal(h.live.store.dailyNotional(a, day()).toString(), '96');
    const sent = calls('/v5/order/create');
    await assert.rejects(place(a, 'exec-floor-002'), limit('DAILY_USER_NOTIONAL'));
    await assert.rejects(place(b, 'exec-floor-003'), limit('DAILY_GLOBAL_NOTIONAL'));
    assert.equal(calls('/v5/order/create'), sent);
    // Both feeds report the same trade; it must not be added twice.
    h.live.orders.applyExecutions([execution(order.orderId, 'floor-fill', '0.0008', '96')], 'venue_ws', link());
    assert.equal(h.live.store.dailyNotional(a, day()).toString(), '96');
  });

  it('deduplicated individual trades raise the cap even before the order update', async () => {
    const { order } = await place(a, 'exec-ledger-001');
    const x = execution(order.orderId, 'floor-part1', '0.0004', '48');
    const y = execution(order.orderId, 'floor-part2', '0.0004', '48');
    assert.equal(h.live.orders.applyExecutions([x, y, x], 'venue_ws', link()), 2);
    h.live.orders.applyExecutions([execution(order.orderId, 'floor-funding', '0', '500', 'Funding')], 'venue_rest', link());
    assert.equal(h.live.store.order(a, order.orderId)?.cum_exec_value, '0');
    assert.equal(h.live.store.dailyNotional(null, day()).toString(), '96');
    await assert.rejects(place(b, 'exec-ledger-002'), limit('DAILY_GLOBAL_NOTIONAL'));
  });

  it('amendment counts realized value plus the unfilled quantity at the new price', async () => {
    const { order } = await place(a, 'exec-amend-001', '0.0015'); // estimated 90
    h.mock.fill(order.orderLinkId, '0.001', '90000'); // realized 90
    const vo = await h.live.venue.getOrderStatus(h.live.links.credentials(a)!.creds, { category: 'spot', symbol: 'BTCUSDT', orderLinkId: order.orderLinkId });
    assert.ok(vo);
    h.live.orders.applyVenueOrder(vo, 'venue_rest', link());
    const sent = calls('/v5/order/amend');
    await assert.rejects(h.live.orders.amend(a, order.orderId, { qty: '0.0014', price: null }), limit('ORDER_NOTIONAL')); // 90+24=114
    assert.equal(calls('/v5/order/amend'), sent);
  });

  it('final authorization and execution-aware reservation are checked together before amendment', async () => {
    const { order } = await place(a, 'exec-gate-001'); // reserved 60
    await place(b, 'exec-gate-002'); // global total 120
    h.live.orders.applyExecutions([execution(order.orderId, 'gate-partial-fill', '0.0005', '40')], 'venue_ws', link());
    const venue = h.live.venue;
    const normal = venue.getInstrument.bind(venue);
    let authorized = true;
    const authorize = () => { if (!authorized) throw new Error('authorization revoked'); };
    venue.getInstrument = async (...args) => {
      const rules = await normal(...args);
      authorized = false; // revoke while asynchronous validation is in flight
      return rules;
    };
    const sent = calls('/v5/order/amend');
    const events = h.live.store.events(order.orderId).length;
    try {
      await assert.rejects(h.live.orders.amend(a, order.orderId, { qty: '0.0012', price: null }, authorize), /authorization revoked/);
      assert.equal(calls('/v5/order/amend'), sent);
      assert.equal(h.live.store.events(order.orderId).length, events);
      assert.equal(h.live.store.order(a, order.orderId)?.notional_estimate, '60');
      assert.equal(h.live.store.dailyNotional(null, day()).toString(), '120');
    } finally {
      venue.getInstrument = normal;
    }
    authorized = true;
    await h.live.orders.amend(a, order.orderId, { qty: '0.0012', price: null }, authorize);
    assert.equal(calls('/v5/order/amend'), sent + 1);
    assert.equal(h.live.store.order(a, order.orderId)?.notional_estimate, '82'); // 40 realized + 42 remaining
    assert.equal(h.live.store.dailyNotional(null, day()).toString(), '142');
    await assert.rejects(place(b, 'exec-gate-003'), limit('DAILY_GLOBAL_NOTIONAL'));
  });

  it('execution feed alone prevents an amendment below already filled quantity', async () => {
    const { order } = await place(a, 'exec-amend-002', '0.0015');
    h.live.orders.applyExecutions([execution(order.orderId, 'filled-before-status', '0.001', '90')], 'venue_ws', link());
    const sent = calls('/v5/order/amend');
    await assert.rejects(h.live.orders.amend(a, order.orderId, { qty: '0.0009', price: null }), (e: Error & { code?: string }) => e.code === 'INVALID_QUANTITY');
    assert.equal(calls('/v5/order/amend'), sent);
  });
});
