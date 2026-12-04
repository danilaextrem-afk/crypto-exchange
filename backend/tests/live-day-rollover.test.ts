/** UTC rollover risk checks with real order commands against the local mock venue. */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { systemClock } from '../src/common/clock.ts';
import { KEY, liveHarness } from './live-support.ts';
import type { LiveHarness } from './live-support.ts';

const DAY = 86_400_000;
const KEY_B = { apiKey: 'SECONDKEY1234567', apiSecret: 'SECONDSECRET1234567890' };
const limit = (l: string) => (e: Error & { details?: { limit?: string } }) => e.details?.limit === l;

describe('LIVE daily limit rollover', () => {
  let h: LiveHarness;
  let a: string;
  let b: string;
  let now: number;
  let midnight: number;
  const place = (u: string, key: string, qty = '0.001') => h.live.orders.place(u, {
    idempotencyKey: key, category: 'spot', symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', qty, price: '50000', timeInForce: 'GTC',
  });
  const calls = (path: string) => h.mock.requests.filter((r) => r.path === path).length;
  const advance = (at: number) => { now = at; h.price.observedAt = now; };

  beforeEach(async () => {
    midnight = Math.floor(Date.now() / DAY) * DAY + DAY;
    now = midnight - 1;
    h = await liveHarness({
      env: { LIVE_MAX_ORDER_NOTIONAL: '100', LIVE_MAX_DAILY_NOTIONAL_PER_USER: '150', LIVE_MAX_DAILY_NOTIONAL_GLOBAL: '150' },
      deps: { clock: { ...systemClock, now: () => now } },
    });
    h.price.observedAt = now;
    h.mock.addKey(KEY);
    h.mock.addKey(KEY_B);
    a = h.user();
    b = h.user();
    await h.live.apiKeys.link(a, KEY);
    await h.live.apiKeys.link(b, KEY_B);
  });
  afterEach(async () => h.close());

  it('open orders carry their reservation across midnight for both caps', async () => {
    await place(a, 'rollover-open01');
    await place(a, 'rollover-open02');
    advance(midnight);
    const sent = calls('/v5/order/create');
    await assert.rejects(place(a, 'rollover-open03'), limit('DAILY_USER_NOTIONAL'));
    await assert.rejects(place(b, 'rollover-open04'), limit('DAILY_GLOBAL_NOTIONAL'));
    assert.equal(calls('/v5/order/create'), sent);
    assert.equal(h.live.store.dailyNotional(a, midnight).toString(), '120');
  });

  it('a prior-day order increase cannot bypass the current-day cap', async () => {
    const { order } = await place(a, 'rollover-amend01');
    advance(midnight);
    await place(a, 'rollover-amend02');
    await h.live.orders.amend(a, order.orderId, { qty: '0.0015', price: null });
    const sent = calls('/v5/order/amend');
    await assert.rejects(h.live.orders.amend(a, order.orderId, { qty: '0.0016', price: null }), limit('DAILY_USER_NOTIONAL'));
    assert.equal(calls('/v5/order/amend'), sent);
    assert.equal(h.live.store.dailyNotional(a, midnight).toString(), '150');
  });

  it('an order closed after midnight still reserves that day, then expires on the next day', async () => {
    const { order } = await place(a, 'rollover-close01');
    advance(midnight);
    assert.equal((await h.live.orders.cancel(a, order.orderId)).state, 'CANCELLED');
    assert.equal(h.live.store.dailyNotional(a, midnight).toString(), '60');
    advance(midnight + DAY);
    assert.equal(h.live.store.dailyNotional(a, midnight + DAY).toString(), '0');
  });

  it('orders definitively rejected or closed yesterday do not reserve today', async () => {
    const { order } = await place(a, 'rollover-old01');
    await h.live.orders.cancel(a, order.orderId);
    h.mock.fault('/v5/order/create', { kind: 'retCode', retCode: 170131 });
    assert.equal((await place(a, 'rollover-old02')).order.state, 'REJECTED');
    advance(midnight);
    assert.equal(h.live.store.dailyNotional(null, midnight).toString(), '0');
    assert.equal((await place(b, 'rollover-old03')).order.state, 'ACKED');
  });

  it('unresolved submissions retain their reservation across midnight', async () => {
    h.mock.fault('/v5/order/create', { kind: 'retCode', retCode: 10000 });
    assert.equal((await place(a, 'rollover-unknown01')).order.state, 'UNKNOWN');
    await place(b, 'rollover-unknown02');
    advance(midnight);
    await assert.rejects(place(b, 'rollover-unknown03'), limit('DAILY_GLOBAL_NOTIONAL'));
    assert.equal(h.live.store.dailyNotional(null, midnight).toString(), '120');
  });

  it('a late execution for an older terminal order restores its reservation once', async () => {
    const { order } = await place(a, 'rollover-late01');
    await h.live.orders.cancel(a, order.orderId);
    const link = h.live.store.activeLink(a)!;
    const row = h.live.store.order(a, order.orderId)!;
    advance(midnight);
    const exec = {
      execId: 'rollover-late-fill', venueOrderId: row.venue_order_id!, orderLinkId: order.orderLinkId,
      category: 'spot' as const, symbol: 'BTCUSDT', side: 'BUY' as const, execPrice: '50000',
      execQty: '0.0001', execValue: '5', execFee: '0', feeCurrency: 'BTC', execType: 'Trade',
      execTime: midnight - 1, isMaker: true,
    };
    assert.equal(h.live.orders.applyExecutions([exec], 'venue_rest', link.id), 1);
    assert.equal(h.live.orders.applyExecutions([exec], 'venue_ws', link.id), 0);
    assert.equal(h.live.store.dailyNotional(a, midnight).toString(), '60');
    assert.equal(h.live.store.dailyNotional(null, midnight).toString(), '60');
  });
});
