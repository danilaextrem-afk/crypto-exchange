/**
 * Regression tests for the independent review of the LIVE layer (findings 1-10). Each test pins the
 * corrected behaviour; see docs/live/LIVE-ARCHITECTURE.md.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { loadConfig } from '../src/config/config.ts';
import { fromRetCode } from '../src/live-trading/errors.ts';
import { LiveClosedError } from '../src/live-trading/gated-venue.ts';
import { KEY, liveHarness } from './live-support.ts';
import type { LiveHarness } from './live-support.ts';

const KEY_B = { apiKey: 'SECONDKEY1234567', apiSecret: 'SECONDSECRET1234567890' };
const code = (c: string) => (e: Error & { code?: string }) => e.code === c;
const limit = (l: string) => (e: Error & { details?: { limit?: string } }) => e.details?.limit === l;

describe('Review findings', () => {
  let h: LiveHarness;
  let user: string;
  let other: string;
  const place = (u: string, key: string, extra: Record<string, unknown> = {}) => h.live.orders.place(u, { idempotencyKey: key, category: 'spot', symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', qty: '0.001', price: '50000', timeInForce: 'GTC', ...extra });
  const createCalls = () => h.mock.requests.filter((r) => r.path === '/v5/order/create').length;
  const dayStart = () => Date.now() - (Date.now() % 86_400_000);

  before(async () => {
    h = await liveHarness();
    h.mock.addKey(KEY);
    h.mock.addKey(KEY_B);
    user = h.user();
    other = h.user();
    await h.live.apiKeys.link(user, KEY);
    await h.live.apiKeys.link(other, KEY_B);
  });
  after(async () => h.close());

  it('concurrent identical order requests return one order and send only once', async () => {
    const sent = createCalls();
    const key = 'idem-concurrent-review-01';
    const [a, b] = await Promise.all([place(user, key), place(user, key)]);
    assert.equal(a.order.orderId, b.order.orderId);
    assert.equal(Number(a.replayed) + Number(b.replayed), 1);
    assert.equal(createCalls(), sent + 1);
    await h.live.orders.cancel(user, a.order.orderId);
  });

  // ---------------------------------------------------------------- 1
  it('#1 only verified retCodes are definitive: 10000, 170007, 10016 and unknown codes are unknown-outcome', () => {
    for (const c of [10000, 170007, 10016, 99999, 110072, 170141]) assert.equal(fromRetCode(c, 'x').definitive, false, String(c));
    for (const c of [10001, 10002, 10003, 10004, 10005, 10006, 10010, 10024, 10027, 110004, 110007, 170131, 170121, 170137, 170193]) assert.equal(fromRetCode(c, 'x').definitive, true, String(c));
  });

  it('#1 a create answered with 10000 / 170007 / an unknown code / 502 / malformed → UNKNOWN (never REJECTED), reservation kept', async () => {
    const faults = [{ kind: 'retCode', retCode: 10000 }, { kind: 'retCode', retCode: 170007 }, { kind: 'retCode', retCode: 123456 }, { kind: 'http', status: 502 }, { kind: 'malformed' }] as const;
    let i = 0;
    for (const fault of faults) {
      const before = h.live.store.dailyNotional(user, dayStart());
      h.mock.fault('/v5/order/create', fault);
      const { order } = await place(user, `idem-r1-${String(i++).padStart(6, '0')}`);
      assert.equal(order.state, 'UNKNOWN', JSON.stringify(fault));
      assert.ok(h.live.store.dailyNotional(user, dayStart()).gt(before), 'reservation kept while UNKNOWN');
      // While its outcome is unknown, no second order on this symbol is sent (it could execute twice).
      await assert.rejects(place(user, `idem-r1-again-${i}`), (e: Error & { code?: string }) => e.code === 'ORDER_OUTCOME_PENDING');
      // The venue has no record of it after the grace period: closed (and flagged), still inside the limit.
      h.db.run('UPDATE live_orders SET sent_at = sent_at - 600000 WHERE id = ?', order.orderId);
      const opened = h.live.links.credentials(user);
      const row = h.live.store.order(user, order.orderId);
      assert.ok(opened && row);
      assert.equal((await h.live.orders.resolve(row, opened.creds, 'reconciliation')).reject_code, 'VENUE_NO_RECORD');
    }
    h.mock.fault('/v5/order/create', { kind: 'retCode', retCode: 170131 });
    assert.equal((await place(user, 'idem-r1-reject')).order.state, 'REJECTED');
  });

  // ---------------------------------------------------------------- 2
  it('#2 a SELL far below the market is limited by qty x market price, not qty x limit price', async () => {
    await assert.rejects(place(user, 'idem-r2-sell01', { side: 'SELL', qty: '0.01', price: '1000' }), limit('ORDER_NOTIONAL'));
  });

  it('#2 no fresh reference price → refused; never estimated from a cache', async () => {
    h.price.value = null;
    try {
      await assert.rejects(place(user, 'idem-r2-noref1'), limit('PRICE_REFERENCE'));
    } finally {
      h.price.value = '60000';
    }
    h.price.observedAt = Date.now() - 60_000;
    try {
      await assert.rejects(place(user, 'idem-r2-stale1'), limit('PRICE_REFERENCE'));
      await assert.rejects(place(user, 'idem-r2-stale2', { type: 'MARKET', price: null }), limit('PRICE_REFERENCE'));
    } finally {
      h.price.observedAt = null;
    }
  });

  it('#2 future and invalid reference timestamps never authorize a venue order', async () => {
    const sent = createCalls();
    try {
      for (const [i, timestamp] of [Date.now() + 60_000, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 123.5].entries()) {
        h.price.observedAt = timestamp;
        await assert.rejects(place(user, `idem-r2-invalid-time-${i}`), limit('PRICE_REFERENCE'));
      }
      assert.equal(createCalls(), sent, 'no order sent for an invalid observation');
    } finally {
      h.price.observedAt = null;
    }
  });

  it('#2 amend uses max(limit, reference) too', async () => {
    const { order } = await place(user, 'idem-r2-amend1', { qty: '0.0015', price: '50000' });
    await assert.rejects(h.live.orders.amend(user, order.orderId, { qty: '0.0017', price: '1000' }), limit('ORDER_NOTIONAL'));
  });

  // ---------------------------------------------------------------- 3
  it('#3 an asynchronous venue reject after the ack moves ACKED → REJECTED and releases the reservation', async () => {
    const { order } = await place(user, 'idem-r3-async1');
    const before = h.live.store.dailyNotional(user, dayStart());
    const link = h.live.store.activeLink(user);
    assert.ok(link);
    const vo = await h.live.venue.getOrderStatus(h.live.links.credentials(user)!.creds, { category: 'spot', symbol: 'BTCUSDT', orderLinkId: order.orderLinkId });
    assert.ok(vo);
    assert.equal(h.live.orders.applyVenueOrder({ ...vo, state: 'REJECTED', venueStatus: 'Rejected', rejectReason: 'EC_Others', updatedTime: vo.updatedTime + 1 }, 'venue_ws', link.id), 'applied');
    assert.equal(h.live.store.order(user, order.orderId)?.state, 'REJECTED');
    assert.ok(h.live.store.dailyNotional(user, dayStart()).lt(before));
  });

  // ---------------------------------------------------------------- 5
  it("#5 one account's rate limit does not block another; a local window is 'not sent', never a recorded refusal", async () => {
    h.mock.fault('/v5/order/create', { kind: 'retCode', retCode: 10006 });
    assert.equal((await place(user, 'idem-r5-limit1')).order.rejectCode, 'VENUE_RATE_LIMITED', 'the venue itself answered 10006');
    const sent = createCalls();
    const b = await place(other, 'idem-r5-other1');
    assert.equal(b.order.state, 'ACKED', 'the other account is not blocked');
    assert.equal(createCalls(), sent + 1);
    const rows = Number(h.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM live_orders WHERE user_id = ?', user)?.n);
    await assert.rejects(place(user, 'idem-r5-limit2'), code('RATE_LIMITED'));
    assert.equal(Number(h.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM live_orders WHERE user_id = ?', user)?.n), rows, 'no order recorded');
    assert.equal(createCalls(), sent + 1, 'nothing sent');
    await new Promise((r) => setTimeout(r, 400)); // the mock's reset timestamp is +300 ms
  });

  // ---------------------------------------------------------------- 8
  it('#8 amend: check + reserve atomically; the larger notional stays reserved while the outcome is unknown', async () => {
    const { order } = await place(user, 'idem-r8-amend1', { qty: '0.001', price: '50000' });
    const before = h.live.store.order(user, order.orderId)?.notional_estimate;
    assert.equal(before, '60'); // qty x max(50000, ref 60000)
    h.mock.fault('/v5/order/amend', { kind: 'timeout', delayMs: 800 });
    await h.live.orders.amend(user, order.orderId, { qty: '0.0015', price: null });
    assert.equal(h.live.store.order(user, order.orderId)?.notional_estimate, '90');
    h.mock.fault('/v5/order/amend', { kind: 'retCode', retCode: 170131 });
    await assert.rejects(h.live.orders.amend(user, order.orderId, { qty: '0.0016', price: null }));
    assert.equal(h.live.store.order(user, order.orderId)?.notional_estimate, '90', 'a definitive refusal restores the previous reservation');
  });

  // ---------------------------------------------------------------- 9
  it('#9 venue events are matched by (link, orderLinkId); another link\'s event is flagged, not applied', async () => {
    const { order } = await place(user, 'idem-r9-match1');
    const otherLink = h.live.store.activeLink(other);
    assert.ok(otherLink);
    const vo = await h.live.venue.getOrderStatus(h.live.links.credentials(user)!.creds, { category: 'spot', symbol: 'BTCUSDT', orderLinkId: order.orderLinkId });
    assert.ok(vo);
    assert.equal(h.live.orders.applyVenueOrder({ ...vo, state: 'FILLED', venueStatus: 'Filled', cumExecQty: '0.001', updatedTime: vo.updatedTime + 5 }, 'venue_ws', otherLink.id), 'conflict');
    assert.equal(h.live.store.order(user, order.orderId)?.state, 'ACKED');
    assert.equal(h.live.orders.applyExecutions([{ execId: 'x-r9-1', venueOrderId: vo.venueOrderId, orderLinkId: order.orderLinkId, category: 'spot', symbol: 'BTCUSDT', side: 'BUY', execPrice: '50000', execQty: '0.001', execValue: '50', execFee: '0', feeCurrency: 'BTC', execType: 'Trade', execTime: Date.now(), isMaker: true }], 'venue_ws', otherLink.id), 0);
    assert.ok(h.live.store.openIssues().some((i) => i.kind === 'UNKNOWN_ORDER_FOR_LINK'));
  });

  // ---------------------------------------------------------------- 10 (cancel path) and 4
  it('#10 kill switch: place and amend are closed, cancelling an existing order still works', async () => {
    const { order } = await place(user, 'idem-r10-kill1');
    h.flags.live_trading = false;
    try {
      const creates = createCalls();
      await assert.rejects(place(user, 'idem-r10-kill2'), LiveClosedError);
      await assert.rejects(h.live.orders.amend(user, order.orderId, { qty: null, price: '49000' }), LiveClosedError);
      assert.equal(createCalls(), creates);
      assert.ok(!h.mock.requests.some((r) => r.path === '/v5/order/amend' && r.body.includes(order.orderLinkId) && r.body.includes('49000')));
      const view = await h.live.orders.cancel(user, order.orderId);
      assert.equal(view.state, 'CANCELLED');
      // Not with LIVE off in the environment or without a valid signed gates file.
      const { order: second } = await (async () => {
        h.flags.live_trading = true;
        const r = await place(user, 'idem-r10-kill3');
        h.flags.live_trading = false;
        return r;
      })();
      h.gateFile.signature = 'AAAA'.repeat(22);
      await assert.rejects(h.live.orders.cancel(user, second.orderId), LiveClosedError);
      h.gateFile.signature = undefined;
    } finally {
      h.flags.live_trading = true;
    }
  });

  it('#10 the gates file needs a valid detached Ed25519 signature and a configured public key', async () => {
    h.gateFile.signature = null;
    assert.deepEqual(h.live.gates.global().reasons, [{ code: 'GATES_SIGNATURE_MISSING' }]);
    h.gateFile.signature = Buffer.alloc(64, 7).toString('base64');
    assert.deepEqual(h.live.gates.global().reasons, [{ code: 'GATES_SIGNATURE_INVALID' }]);
    h.gateFile.signature = undefined;
    const original = h.gateFile.text;
    h.gateFile.text = (original ?? '').replace('Test Owner', 'Someone Else');
    // Re-signed on the fly by the harness: valid. A text changed AFTER signing is not:
    const { signGates } = await import('./live-support.ts');
    h.gateFile.signature = signGates(original ?? '');
    assert.deepEqual(h.live.gates.global().reasons, [{ code: 'GATES_SIGNATURE_INVALID' }]);
    h.gateFile.text = original;
    h.gateFile.signature = undefined;
    assert.equal(h.live.gates.global().open, true);
    const noKey = await liveHarness({ env: { LIVE_GATES_PUBLIC_KEY: '' } });
    try {
      assert.deepEqual(noKey.live.gates.global().reasons, [{ code: 'GATES_PUBLIC_KEY_MISSING' }]);
    } finally {
      await noKey.close();
    }
  });

  it('records a LIVE gate transition once and keeps its log free of approval data', async () => {
    const events: unknown[] = [];
    let auditAvailable = true;
    const isolated = await liveHarness({ deps: {
      audit: (event, context) => {
        if (!auditAvailable) throw new Error('test audit unavailable');
        events.push({ event, details: context.details });
      },
    } });
    try {
      await isolated.live.tick();
      await isolated.live.tick();
      isolated.flags.live_trading = false;
      auditAvailable = false;
      await isolated.live.tick();
      assert.equal(events.length, 1);
      auditAvailable = true;
      await isolated.live.tick();
      await isolated.live.tick();
      isolated.flags.live_trading = true;
      await isolated.live.tick();

      assert.deepEqual(events, [
        { event: 'live.release_gate_changed', details: { venueEnv: 'testnet', open: true, reasons: '' } },
        { event: 'live.release_gate_changed', details: { venueEnv: 'testnet', open: false, reasons: 'FLAG_LIVE_TRADING_OFF' } },
        { event: 'live.release_gate_changed', details: { venueEnv: 'testnet', open: true, reasons: '' } },
      ]);
      const notices = isolated.logs.map((line) => JSON.parse(line)).filter((line) => line.event === 'live.release_gate_changed');
      assert.deepEqual(notices.map((line) => line.level), ['info', 'warn', 'info']);
      assert.ok(notices.every((line) => !JSON.stringify(line).includes('Test Owner')));
    } finally {
      await isolated.close();
    }
  });

  it('keeps LIVE closed after a newer signed release decision withdraws approval', async () => {
    const isolated = await liveHarness();
    try {
      assert.equal(isolated.live.gates.global().open, true);
      const approval = isolated.gateFile.text;
      const withdrawn = JSON.parse(approval ?? '');
      withdrawn.sequence = 2;
      withdrawn.gates.legal.status = 'PENDING';
      isolated.gateFile.text = JSON.stringify(withdrawn);
      assert.deepEqual(isolated.live.gates.global().reasons, [{ code: 'GATE_NOT_PASSED', gate: 'legal' }]);

      isolated.gateFile.text = approval;
      assert.deepEqual(isolated.live.gates.global().reasons, [{ code: 'GATES_SEQUENCE_REJECTED' }]);
    } finally {
      await isolated.close();
    }
  });

  it('#4 unlink is refused while the link has open orders; cancel-all then unlink; secret kept until then', async () => {
    const { order } = await place(other, 'idem-r4-open01');
    const link = h.live.store.activeLink(other);
    assert.ok(link);
    assert.throws(() => h.live.unlink(other, link.id), (e: Error & { code?: string; details?: { orders?: unknown[] } }) => e.code === 'LIVE_OPEN_ORDERS' && (e.details?.orders?.length ?? 0) >= 1);
    assert.notEqual(h.live.store.linkById(link.id)?.sealed_credentials, null);
    const results = await h.live.cancelAll(other, link.id);
    assert.ok(results.some((r) => r.orderId === order.orderId && r.state === 'CANCELLED'));
    assert.equal(h.live.unlink(other, link.id), true);
    assert.equal(h.live.store.linkById(link.id)?.sealed_credentials, null);
  });
});

describe('#7 SERVER_SECRET', () => {
  it('linking is refused when the sealing key lives in the database', async () => {
    const h = await liveHarness({ externalSecret: false });
    try {
      h.mock.addKey(KEY);
      await assert.rejects(h.live.apiKeys.link(h.user(), KEY), (e: Error & { details?: { reason?: string } }) => e.details?.reason === 'SERVER_SECRET_REQUIRED');
      assert.equal(h.mock.requests.length, 0, 'nothing sent');
    } finally {
      await h.close();
    }
  });

  it('LIVE on mainnet does not start without SERVER_SECRET, in any environment', () => {
    assert.throws(() => loadConfig({ NODE_ENV: 'development', LIVE_TRADING_ENABLED: 'true', LIVE_VENUE_ENV: 'mainnet' }), /SERVER_SECRET/);
    assert.doesNotThrow(() => loadConfig({ NODE_ENV: 'development', LIVE_TRADING_ENABLED: 'true', LIVE_VENUE_ENV: 'mainnet', SERVER_SECRET: 's'.repeat(40) }));
  });
});
