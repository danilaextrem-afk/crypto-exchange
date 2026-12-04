/**
 * LIVE daily notional limits (per account and platform-wide). These caps bound how much a real account can
 * trade per UTC day, so they are pinned explicitly. Each order here is qty 0.001 x reference 60 000 = 60.
 * Runs against the local mock venue only: no request ever leaves this machine.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { KEY, liveHarness } from './live-support.ts';
import type { LiveHarness } from './live-support.ts';

const KEY_B = { apiKey: 'SECONDKEY1234567', apiSecret: 'SECONDSECRET1234567890' };
const limit = (l: string) => (e: Error & { details?: { limit?: string } }) => e.details?.limit === l;
const dayStart = () => Date.now() - (Date.now() % 86_400_000);

describe('LIVE daily notional limits', () => {
  let h: LiveHarness;
  let a: string;
  let b: string;
  const place = (u: string, key: string, extra: Record<string, unknown> = {}) => h.live.orders.place(u, { idempotencyKey: key, category: 'spot', symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', qty: '0.001', price: '50000', timeInForce: 'GTC', ...extra });
  const createCalls = () => h.mock.requests.filter((r) => r.path === '/v5/order/create').length;

  async function start(env: Record<string, string>): Promise<void> {
    h = await liveHarness({ env: { LIVE_MAX_ORDER_NOTIONAL: '100', ...env } });
    h.mock.addKey(KEY);
    h.mock.addKey(KEY_B);
    a = h.user();
    b = h.user();
    await h.live.apiKeys.link(a, KEY);
    await h.live.apiKeys.link(b, KEY_B);
  }
  afterEach(async () => h.close());

  describe('per account', () => {
    beforeEach(async () => start({ LIVE_MAX_DAILY_NOTIONAL_PER_USER: '150', LIVE_MAX_DAILY_NOTIONAL_GLOBAL: '10000' }));

    it('the order that would cross the daily limit is refused before anything is sent, and another account is unaffected', async () => {
      assert.equal((await place(a, 'idem-d-a00001')).order.state, 'ACKED');
      assert.equal((await place(a, 'idem-d-a00002')).order.state, 'ACKED'); // 120 of 150
      const sent = createCalls();
      await assert.rejects(place(a, 'idem-d-a00003'), limit('DAILY_USER_NOTIONAL')); // 180 > 150
      assert.equal(createCalls(), sent, 'nothing reached the venue');
      assert.equal(h.live.store.dailyNotional(a, dayStart()).toString(), '120', 'a refused order reserves nothing');
      assert.equal((await place(b, 'idem-d-b00001')).order.state, 'ACKED', 'the other account has its own budget');
    });

    it('an order the venue refused releases its budget; an order that is still UNKNOWN keeps it', async () => {
      h.mock.fault('/v5/order/create', { kind: 'retCode', retCode: 170131 });
      assert.equal((await place(a, 'idem-d-rej001')).order.state, 'REJECTED');
      assert.equal(h.live.store.dailyNotional(a, dayStart()).toString(), '0');

      h.mock.fault('/v5/order/create', { kind: 'retCode', retCode: 10000 });
      assert.equal((await place(a, 'idem-d-unk001')).order.state, 'UNKNOWN');
      assert.equal(h.live.store.dailyNotional(a, dayStart()).toString(), '60', 'unknown outcome: may have traded, so it stays reserved');
    });

    it('a replayed idempotency key at the limit returns the original order instead of a limit error', async () => {
      const first = await place(a, 'idem-d-rep001');
      await place(a, 'idem-d-rep002'); // 120
      await assert.rejects(place(a, 'idem-d-rep003'), limit('DAILY_USER_NOTIONAL'));
      const again = await place(a, 'idem-d-rep001');
      assert.deepEqual([again.replayed, again.order.orderId], [true, first.order.orderId]);
    });

    it('an acknowledged reduction does not release budget while venue status is unavailable', async () => {
      const { order } = await place(a, 'idem-d-amend01', { qty: '0.0015' }); // 90
      await place(a, 'idem-d-amend02'); // 150
      const status = h.live.venue.getOrderStatus;
      try {
        h.live.venue.getOrderStatus = async () => { throw new Error('status unavailable'); };
        await h.live.orders.amend(a, order.orderId, { qty: '0.0005', price: null });
      } finally {
        h.live.venue.getOrderStatus = status;
      }
      const sent = createCalls();
      await assert.rejects(place(a, 'idem-d-amend03'), limit('DAILY_USER_NOTIONAL'));
      assert.equal(createCalls(), sent, 'the extra order never reached the venue');
      assert.equal(h.live.store.dailyNotional(a, dayStart()).toString(), '150');
    });

    it('even a confirmed reduction retains the daily high-water mark; increases and refusals use it', async () => {
      const { order } = await place(a, 'idem-d-amend04', { qty: '0.0015' }); // 90
      await h.live.orders.amend(a, order.orderId, { qty: '0.001', price: null });
      const current = h.live.store.order(a, order.orderId);
      assert.equal(current?.qty, '0.001', 'the actual order was reduced');
      assert.equal(current?.notional_estimate, '90', 'daily budget cannot be reused');
      await h.live.orders.amend(a, order.orderId, { qty: '0.0016', price: null });
      assert.equal(h.live.store.dailyNotional(a, dayStart()).toString(), '96');
      h.mock.fault('/v5/order/amend', { kind: 'retCode', retCode: 170131 });
      await assert.rejects(h.live.orders.amend(a, order.orderId, { qty: '0.00165', price: null }));
      assert.equal(h.live.store.dailyNotional(a, dayStart()).toString(), '96');
    });

    it('parallel requests cannot overshoot the limit: exactly two of five get through, one venue order each', async () => {
      const results = await Promise.allSettled([1, 2, 3, 4, 5].map((i) => place(a, `idem-d-par00${i}`)));
      const ok = results.filter((r) => r.status === 'fulfilled');
      const refused = results.filter((r) => r.status === 'rejected');
      assert.equal(ok.length, 2, JSON.stringify(results.map((r) => r.status)));
      for (const r of refused) assert.ok(limit('DAILY_USER_NOTIONAL')((r as PromiseRejectedResult).reason));
      assert.equal(createCalls(), 2);
      assert.equal(h.live.store.dailyNotional(a, dayStart()).toString(), '120');
    });
  });

  describe('platform-wide', () => {
    beforeEach(async () => start({ LIVE_MAX_DAILY_NOTIONAL_PER_USER: '150', LIVE_MAX_DAILY_NOTIONAL_GLOBAL: '150' }));

    it('a reduction cannot free global budget for a different account', async () => {
      const { order } = await place(a, 'idem-g-amend01', { qty: '0.0015' });
      await place(a, 'idem-g-amend02'); // global 150
      await h.live.orders.amend(a, order.orderId, { qty: '0.001', price: null });
      const sent = createCalls();
      await assert.rejects(place(b, 'idem-g-amend03', { qty: '0.0005' }), limit('DAILY_GLOBAL_NOTIONAL'));
      assert.equal(createCalls(), sent);
      assert.equal(h.live.store.dailyNotional(null, dayStart()).toString(), '150');
    });

    it('the global limit stops an account that is still under its own', async () => {
      await place(a, 'idem-g-a00001');
      await place(a, 'idem-g-a00002'); // global 120
      const sent = createCalls();
      await assert.rejects(place(b, 'idem-g-b00001'), limit('DAILY_GLOBAL_NOTIONAL')); // b has used 0 of 150, the platform 180 > 150
      assert.equal(createCalls(), sent);
      assert.equal(h.live.store.dailyNotional(b, dayStart()).toString(), '0');
    });
  });
});
