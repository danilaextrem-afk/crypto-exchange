/**
 * Contract tests of the Bybit V5 adapter and the LIVE order pipeline against a local mock built from the
 * documented shapes (tests/mock-bybit-v5.ts). No network: everything runs on 127.0.0.1.
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { systemClock } from '../src/common/clock.ts';
import { silentLogger } from '../src/common/logger.ts';
import { BybitV5Venue } from '../src/live-trading/bybit/bybit-v5-venue.ts';
import { outboundTransport, bybitLiveRules } from '../src/live-trading/bybit/transport.ts';
import type { VenueTransport } from '../src/live-trading/bybit/transport.ts';
import { isVenueError, VenueError } from '../src/live-trading/errors.ts';
import type { LiveCategory } from '../src/live-trading/types.ts';
import { signRest, signWsAuth } from '../src/live-trading/bybit/signing.ts';
import { MockBybitV5 } from './mock-bybit-v5.ts';
import { KEY, liveHarness } from './live-support.ts';
import type { LiveHarness } from './live-support.ts';
import { waitFor } from './e2e-support.ts';

function venue(mock: MockBybitV5, transport?: VenueTransport): BybitV5Venue {
  return new BybitV5Venue({ env: 'testnet', restUrl: mock.url, wsUrl: mock.wsUrl, transport: transport ?? outboundTransport(bybitLiveRules(mock.url)), clock: systemClock, logger: silentLogger, timeoutMs: 400 });
}

async function rejects(promise: Promise<unknown>, kind: string, definitive?: boolean): Promise<VenueError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(isVenueError(error), `expected a VenueError, got ${String(error)}`);
    assert.equal(error.kind, kind);
    if (definitive !== undefined) assert.equal(error.definitive, definitive);
    return error;
  }
  throw new Error('expected a rejection');
}

describe('Bybit V5 signing (documented algorithm)', () => {
  it('REST: HMAC-SHA256 hex of timestamp + key + recvWindow + payload; WS: of "GET/realtime" + expires', () => {
    // Independent re-computation with the documented string layout.
    const expected = createHmac('sha256', 'secret').update('1658384314791key5000category=spot').digest('hex');
    assert.equal(signRest('secret', 1658384314791, 'key', 5000, 'category=spot'), expected);
    assert.equal(signWsAuth('secret', 1662350400000), createHmac('sha256', 'secret').update('GET/realtime1662350400000').digest('hex'));
    assert.match(signWsAuth('secret', 1662350400000), /^[0-9a-f]{64}$/);
  });
});

describe('Bybit V5 adapter against the mock', () => {
  let mock: MockBybitV5;
  before(async () => {
    mock = new MockBybitV5();
    await mock.start();
    mock.addKey(KEY);
  });
  after(async () => mock.stop());

  it('every private request is signed correctly (verified by the mock) and carries the documented headers', async () => {
    const v = venue(mock);
    const balances = await v.getBalances(KEY);
    assert.deepEqual(balances.map((b) => b.coin), ['USDT']);
    const last = mock.requests.filter((r) => r.signed).at(-1);
    assert.ok(last?.signatureOk);
    assert.ok(last?.headers['x-bapi-timestamp'] !== undefined && last.headers['x-bapi-recv-window'] === '5000');
    assert.equal(last?.headers.referer, undefined, 'no broker header unless configured');
  });

  it('a wrong secret is refused by the venue (10004 → AUTH, definitive)', async () => {
    await rejects(venue(mock).getBalances({ apiKey: KEY.apiKey, apiSecret: 'WRONGSECRET123456789' }), 'AUTH', true);
  });

  it('clock skew: the offset to the server time is measured and applied (server 30 s ahead)', async () => {
    mock.serverOffsetMs = 30_000;
    try {
      const v = venue(mock);
      await v.getBalances(KEY);
      const offset = v.health().clockOffsetMs ?? 0;
      assert.ok(Math.abs(offset - 30_000) < 2_000, `offset ${offset}`);
    } finally {
      mock.serverOffsetMs = 0;
    }
  });

  it('clock skew appearing later: a read gets 10002, resyncs the clock and succeeds', async () => {
    const v = venue(mock);
    await v.getBalances(KEY); // synced at offset 0
    mock.serverOffsetMs = -20_000;
    try {
      const balances = await v.getBalances(KEY);
      assert.equal(balances.length, 1);
    } finally {
      mock.serverOffsetMs = 0;
    }
  });

  it('rate limit (10006) on a read: waits for the reset and retries; the headers are tracked', async () => {
    const v = venue(mock);
    mock.fault('/v5/account/wallet-balance', { kind: 'retCode', retCode: 10006, retMsg: 'Too many visits!' });
    const balances = await v.getBalances(KEY);
    assert.equal(balances.length, 1);
    assert.equal(v.health().rateLimit.limit, 10);
  });

  it('rate limit (10006) on order creation: definitive, NOT retried', async () => {
    const v = venue(mock);
    const before = mock.requests.filter((r) => r.path === '/v5/order/create').length;
    mock.fault('/v5/order/create', { kind: 'retCode', retCode: 10006 });
    await rejects(v.placeOrder(KEY, { category: 'spot', symbol: 'BTCUSDT', side: 'BUY', orderType: 'LIMIT', qty: '0.001', price: '50000', timeInForce: 'GTC', orderLinkId: 'vx-ratelimit-1' }), 'RATE_LIMITED', true);
    assert.equal(mock.requests.filter((r) => r.path === '/v5/order/create').length, before + 1, 'exactly one attempt');
  });

  it('HTTP 403 is a regional refusal (VENUE_UNAVAILABLE_REGION), never retried on another host', async () => {
    const v = venue(mock);
    const hosts = new Set<string>();
    const spy: VenueTransport = async (r) => {
      hosts.add(new URL(r.url).origin);
      return outboundTransport(bybitLiveRules(mock.url))(r);
    };
    mock.fault('/v5/account/wallet-balance', { kind: 'http', status: 403, body: 'Forbidden' });
    await rejects(venue(mock, spy).getBalances(KEY), 'UNAVAILABLE_REGION', true);
    assert.deepEqual([...hosts], [mock.url]);
    void v;
  });

  it('malformed answers are refused, never half-used', async () => {
    mock.fault('/v5/order/realtime', { kind: 'malformed' });
    await rejects(venue(mock).getOpenOrders(KEY, 'spot'), 'MALFORMED_RESPONSE');
  });

  it('a read survives one 5xx and one timeout (bounded retries)', async () => {
    mock.fault('/v5/order/realtime', { kind: 'http', status: 502 });
    mock.fault('/v5/order/realtime', { kind: 'timeout', delayMs: 800 });
    const open = await venue(mock).getOpenOrders(KEY, 'spot');
    assert.ok(Array.isArray(open));
  });

  it('order create timeout → non-definitive error (the caller must resolve by orderLinkId), sent exactly once', async () => {
    const v = venue(mock);
    mock.fault('/v5/order/create', { kind: 'applyThenTimeout', delayMs: 800 });
    const before = mock.requests.filter((r) => r.path === '/v5/order/create').length;
    const error = await rejects(v.placeOrder(KEY, { category: 'spot', symbol: 'BTCUSDT', side: 'BUY', orderType: 'LIMIT', qty: '0.001', price: '50000', timeInForce: 'GTC', orderLinkId: 'vx-timeout-1' }), 'TIMEOUT', false);
    assert.equal(error.definitive, false);
    assert.equal(mock.requests.filter((r) => r.path === '/v5/order/create').length, before + 1);
    const found = await v.getOrderStatus(KEY, { category: 'spot', symbol: 'BTCUSDT', orderLinkId: 'vx-timeout-1' });
    assert.equal(found?.state, 'ACKED');
  });

  it('key info: permissions and IP list are parsed strictly', async () => {
    const info = await venue(mock).getKeyInfo(KEY);
    assert.equal(info.apiKey, KEY.apiKey);
    assert.deepEqual(info.permissions.Spot, ['SpotTrade']);
    assert.deepEqual(info.ips, ['203.0.113.10']);
  });
});

describe('LIVE order pipeline (open gates, mock venue)', () => {
  let h: LiveHarness;
  let user: string;
  before(async () => {
    h = await liveHarness();
    h.mock.addKey(KEY);
    user = h.user();
    await h.live.apiKeys.link(user, KEY);
  });
  after(async () => h.close());

  const place = (key: string, extra: Record<string, unknown> = {}) => h.live.orders.place(user, { idempotencyKey: key, category: 'spot', symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', qty: '0.001', price: '50000', timeInForce: 'GTC', ...extra });

  it('an unlink during instrument lookup prevents the pending order from reaching Bybit', async (t) => {
    const account = h.user();
    const link = await h.live.apiKeys.link(account, KEY);
    const original = h.live.venue.getInstrument.bind(h.live.venue);
    let began!: () => void;
    let finish!: () => void;
    const enteredLookup = new Promise<void>((resolve) => { began = resolve; });
    const releaseLookup = new Promise<void>((resolve) => { finish = resolve; });
    const lookup = t.mock.method(h.live.venue, 'getInstrument', async (category: LiveCategory, symbol: string) => {
      began();
      await releaseLookup;
      return original(category, symbol);
    });
    const before = h.mock.requests.filter((r) => r.path === '/v5/order/create').length;
    const request = h.live.orders.place(account, { idempotencyKey: 'idem-unlink-race', category: 'spot', symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', qty: '0.001', price: '50000', timeInForce: 'GTC' });
    try {
      await enteredLookup;
      assert.ok(h.live.unlink(account, link.linkId));
    } finally {
      finish();
      lookup.mock.restore();
    }
    await assert.rejects(request, (e: Error & { code?: string }) => e.code === 'LIVE_TRADING_CLOSED');
    assert.equal(h.live.store.orderByIdempotency(account, 'idem-unlink-race'), undefined);
    assert.equal(h.mock.requests.filter((r) => r.path === '/v5/order/create').length, before);
  });

  it('place → ACKED; orderLinkId persisted before sending; every transition audited', async () => {
    const { order } = await place('idem-place-0001');
    assert.equal(order.state, 'ACKED');
    assert.match(order.orderLinkId, /^vx-[0-9a-f]{32}$/);
    const events = h.live.store.events(order.orderId).map((e) => `${e.from_state ?? '-'}>${e.to_state}`);
    assert.deepEqual(events, ['->CREATED', 'CREATED>SENT', 'SENT>ACKED']);
    const sent = h.mock.requests.find((r) => r.path === '/v5/order/create' && r.body.includes(order.orderLinkId));
    assert.ok(sent?.signatureOk);
  });

  it('replayed idempotency key → the same order, no second venue order; a different payload → 409', async () => {
    const first = await place('idem-replay-0001');
    const creates = h.mock.requests.filter((r) => r.path === '/v5/order/create').length;
    const again = await place('idem-replay-0001');
    assert.equal(again.replayed, true);
    assert.equal(again.order.orderId, first.order.orderId);
    assert.equal(h.mock.requests.filter((r) => r.path === '/v5/order/create').length, creates);
    await assert.rejects(place('idem-replay-0001', { qty: '0.002' }), (e: Error & { code?: string }) => e.code === 'IDEMPOTENCY_CONFLICT');
  });

  it('two concurrent requests with one key → exactly one venue order', async () => {
    const creates = h.mock.requests.filter((r) => r.path === '/v5/order/create').length;
    const [a, b] = await Promise.all([place('idem-race-00001'), place('idem-race-00001')]);
    assert.equal(a.order.orderId, b.order.orderId);
    assert.equal(h.mock.requests.filter((r) => r.path === '/v5/order/create').length, creates + 1);
  });

  it('venue reject → REJECTED with the typed reason', async () => {
    h.mock.fault('/v5/order/create', { kind: 'retCode', retCode: 170131, retMsg: 'Balance insufficient' });
    const { order } = await place('idem-reject-001');
    assert.equal(order.state, 'REJECTED');
    assert.equal(order.rejectCode, 'VENUE_INSUFFICIENT_BALANCE');
  });

  it('instrument rules: off-step qty and off-tick price are refused before anything is sent', async () => {
    const creates = h.mock.requests.filter((r) => r.path === '/v5/order/create').length;
    await assert.rejects(place('idem-rules-0001', { qty: '0.0000001' }), (e: Error & { code?: string }) => e.code === 'INVALID_QUANTITY');
    await assert.rejects(place('idem-rules-0002', { price: '50000.001' }), (e: Error & { code?: string }) => e.code === 'INVALID_PRICE');
    assert.equal(h.mock.requests.filter((r) => r.path === '/v5/order/create').length, creates);
  });

  it('risk limits: per order, symbol allow-list, spot only', async () => {
    await assert.rejects(place('idem-risk-00001', { qty: '0.01' }), (e: Error & { code?: string; details?: { limit?: string } }) => e.code === 'RISK_LIMIT' && e.details?.limit === 'ORDER_NOTIONAL');
    await assert.rejects(place('idem-risk-00002', { symbol: 'ETHUSDT' }), (e: Error & { details?: { limit?: string } }) => e.details?.limit === 'SYMBOL');
    await assert.rejects(place('idem-risk-00003', { category: 'linear' }), (e: Error & { details?: { limit?: string } }) => e.details?.limit === 'CATEGORY');
  });

  it('timeout on create → UNKNOWN → resolved by orderLinkId (one venue order, no resend)', async () => {
    h.mock.fault('/v5/order/create', { kind: 'applyThenTimeout', delayMs: 800 });
    const creates = h.mock.requests.filter((r) => r.path === '/v5/order/create').length;
    const { order } = await place('idem-unknown-01');
    assert.equal(order.state, 'ACKED');
    assert.equal(h.mock.requests.filter((r) => r.path === '/v5/order/create').length, creates + 1);
    const states = h.live.store.events(order.orderId).map((e) => e.to_state);
    assert.deepEqual(states, ['CREATED', 'SENT', 'UNKNOWN', 'ACKED']);
  });

  it('timeout BEFORE the venue saw it → stays UNKNOWN, then closed as REJECTED + flagged after the grace period', async () => {
    h.mock.fault('/v5/order/create', { kind: 'timeout', delayMs: 800 });
    const { order } = await place('idem-unknown-02');
    assert.equal(order.state, 'UNKNOWN');
    h.db.run('UPDATE live_orders SET sent_at = sent_at - 60000 WHERE id = ?', order.orderId);
    const row = h.live.store.order(user, order.orderId);
    assert.ok(row);
    const opened = h.live.links.credentials(user);
    assert.ok(opened);
    const after = await h.live.orders.resolve(row, opened.creds, 'reconciliation');
    assert.equal(after.state, 'REJECTED');
    assert.equal(after.reject_code, 'VENUE_NO_RECORD');
    assert.ok(h.live.store.openIssues().some((i) => i.kind === 'UNKNOWN_CLOSED_NO_RECORD' && i.order_id === order.orderId));
  });

  it('while an order of this account has an unknown outcome, no new order on that symbol is sent; a no-record close still counts in the daily limit', async () => {
    h.mock.fault('/v5/order/create', { kind: 'timeout', delayMs: 800 });
    const { order } = await place('idem-unknown-03');
    assert.equal(order.state, 'UNKNOWN');
    const creates = h.mock.requests.filter((r) => r.path === '/v5/order/create').length;
    // A retry with a NEW key would be a second venue order if the first one did reach the venue.
    await assert.rejects(place('idem-unknown-04'), (e: Error & { code?: string }) => e.code === 'ORDER_OUTCOME_PENDING');
    assert.equal(h.mock.requests.filter((r) => r.path === '/v5/order/create').length, creates, 'nothing sent while the outcome is unknown');
    const counted = h.live.store.dailyNotional(user, 0);
    h.db.run('UPDATE live_orders SET sent_at = sent_at - 600000 WHERE id = ?', order.orderId);
    const row = h.live.store.order(user, order.orderId);
    const opened = h.live.links.credentials(user);
    assert.ok(row && opened);
    const closed = await h.live.orders.resolve(row, opened.creds, 'reconciliation');
    assert.equal(closed.reject_code, 'VENUE_NO_RECORD');
    // The venue had no record, but it may still surface: its value stays inside today's limit.
    assert.equal(h.live.store.dailyNotional(user, 0).toString(), counted.toString());
    // A venue refusal, by contrast, frees the limit.
    h.mock.fault('/v5/order/create', { kind: 'retCode', retCode: 170131, retMsg: 'Balance insufficient' });
    const refused = await place('idem-unknown-05');
    assert.equal(refused.order.state, 'REJECTED');
    assert.equal(h.live.store.dailyNotional(user, 0).toString(), counted.toString());
  });

  it('partial fills, duplicate executions, fees from the venue, then cancel', async () => {
    const { order } = await place('idem-fills-0001', { qty: '0.001' });
    const opened = h.live.links.credentials(user);
    assert.ok(opened);
    h.mock.fill(order.orderLinkId, '0.0004', '50000', { fee: '0.0000004' });
    h.mock.fill(order.orderLinkId, '0.0002', '50000', { fee: '0.0000002' });
    const executions = await h.live.venue.getExecutions(opened.creds, { category: 'spot', orderLinkId: order.orderLinkId });
    assert.equal(h.live.orders.applyExecutions(executions, 'venue_rest', h.live.store.activeLink(user)!.id), 2);
    assert.equal(h.live.orders.applyExecutions([...executions, ...executions], 'venue_ws', h.live.store.activeLink(user)!.id), 0, 'duplicates ignored');
    const status = await h.live.venue.getOrderStatus(opened.creds, { category: 'spot', symbol: 'BTCUSDT', orderLinkId: order.orderLinkId });
    assert.ok(status);
    h.live.orders.applyVenueOrder(status, 'venue_rest', h.live.store.activeLink(user)!.id);
    let view = h.live.orders.view(h.live.store.order(user, order.orderId) as never);
    assert.equal(view.state, 'PARTIALLY_FILLED');
    assert.equal(view.filledQty, '0.0006');
    assert.deepEqual(view.fees, [{ currency: 'BTC', amount: '0.0000006' }]);
    view = await h.live.orders.cancel(user, order.orderId);
    assert.equal(view.state, 'CANCELLED');
    assert.equal(view.venueStatus, 'PartiallyFilledCanceled');
  });

  it('amend: price change acknowledged by the venue and recorded', async () => {
    const { order } = await place('idem-amend-0001');
    const view = await h.live.orders.amend(user, order.orderId, { qty: null, price: '49000' });
    assert.equal(view.price, '49000');
    assert.ok(h.live.store.events(order.orderId).some((e) => e.reason === 'amend_acked'));
  });

  it('a stale venue update is ignored; an impossible one is flagged, not applied', async () => {
    const { order } = await place('idem-stale-0001');
    const opened = h.live.links.credentials(user);
    assert.ok(opened);
    h.mock.fill(order.orderLinkId, '0.001', '50000');
    const filled = await h.live.venue.getOrderStatus(opened.creds, { category: 'spot', symbol: 'BTCUSDT', orderLinkId: order.orderLinkId });
    assert.ok(filled);
    assert.equal(h.live.orders.applyVenueOrder(filled, 'venue_rest', h.live.store.activeLink(user)!.id), 'applied');
    assert.equal(h.live.orders.applyVenueOrder({ ...filled, updatedTime: filled.updatedTime - 1_000, state: 'ACKED', venueStatus: 'New' }, 'venue_ws', h.live.store.activeLink(user)!.id), 'stale');
    assert.equal(h.live.orders.applyVenueOrder({ ...filled, updatedTime: filled.updatedTime + 1_000, state: 'ACKED', venueStatus: 'New' }, 'venue_ws', h.live.store.activeLink(user)!.id), 'conflict');
    assert.equal(h.live.store.order(user, order.orderId)?.state, 'FILLED');
    assert.ok(h.live.store.openIssues().some((i) => i.kind === 'STATE_CONFLICT' && i.order_id === order.orderId));
  });

  it('crash recovery: CREATED is closed as not sent; SENT is resolved by query', async () => {
    const link = h.live.store.activeLink(user);
    assert.ok(link);
    const created = h.live.store.insertOrder({ userId: user, linkId: link.id, idempotencyKey: 'idem-crash-0001', requestHash: 'x', orderLinkId: 'vx-crash-created', category: 'spot', symbol: 'BTCUSDT', side: 'BUY', orderType: 'LIMIT', qty: '0.001', price: '50000', timeInForce: 'GTC', notional: '50' });
    // A SENT order the venue did receive (the server died before the answer).
    const sentRow = h.live.store.transition(h.live.store.insertOrder({ userId: user, linkId: link.id, idempotencyKey: 'idem-crash-0002', requestHash: 'y', orderLinkId: 'vx-crash-sent', category: 'spot', symbol: 'BTCUSDT', side: 'BUY', orderType: 'LIMIT', qty: '0.001', price: '50000', timeInForce: 'GTC', notional: '50' }), 'SENT', 'sending', 'api', { sent_at: Date.now() });
    await h.live.venue.placeOrder(h.live.links.credentials(user)!.creds, { category: 'spot', symbol: 'BTCUSDT', side: 'BUY', orderType: 'LIMIT', qty: '0.001', price: '50000', timeInForce: 'GTC', orderLinkId: 'vx-crash-sent' });
    const result = await h.live.orders.recover();
    assert.ok(result.notSent >= 1 && result.resolved >= 1);
    assert.equal(h.live.store.order(user, created.id)?.state, 'REJECTED');
    assert.equal(h.live.store.order(user, sentRow.id)?.state, 'ACKED');
  });

  it('the audit table is append-only (UPDATE and DELETE are refused by the database)', () => {
    assert.throws(() => h.db.run("UPDATE live_order_events SET reason = 'x'"), /append-only/);
    assert.throws(() => h.db.run('DELETE FROM live_order_events'), /append-only/);
    assert.throws(() => h.db.run('DELETE FROM live_executions'), /append-only/);
  });
});

describe('Private stream: drop → reconnect → REST resync without losing or double-counting fills', () => {
  let h: LiveHarness;
  let user: string;
  before(async () => {
    h = await liveHarness();
    h.mock.addKey(KEY);
    user = h.user();
    await h.live.apiKeys.link(user, KEY);
  });
  after(async () => h.close());

  it('authenticates, applies fills from the stream, survives a drop with missed messages, and resyncs', async () => {
    const link = h.live.store.activeLink(user);
    assert.ok(link);
    h.live.syncStreams();
    const stream = () => h.live.streamFor(link.id);
    await waitFor(() => stream()?.trusted, 5_000, 'stream trusted');
    const { order } = await h.live.orders.place(user, { idempotencyKey: 'idem-ws-000001', category: 'spot', symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', qty: '0.001', price: '50000', timeInForce: 'GTC' });
    h.mock.fill(order.orderLinkId, '0.0003', '50000', { duplicateWs: true });
    await waitFor(() => h.live.store.executions(user, order.orderId, 10).length === 1 && h.live.store.order(user, order.orderId)?.state === 'PARTIALLY_FILLED', 3_000, 'ws fill applied');
    // Connection drops; fills happen while nothing is delivered.
    h.mock.deliverWs = false;
    h.mock.dropAll();
    h.mock.fill(order.orderLinkId, '0.0007', '50000');
    await waitFor(() => stream()?.trusted === false, 2_000, 'untrusted after drop');
    h.mock.deliverWs = true;
    await waitFor(() => stream()?.trusted, 5_000, 'trusted again after resync');
    const row = h.live.store.order(user, order.orderId);
    assert.equal(row?.state, 'FILLED');
    assert.equal(row?.cum_exec_qty, '0.001');
    assert.equal(h.live.store.executions(user, order.orderId, 10).length, 2, 'two fills, none lost, none doubled');
    assert.equal(h.live.store.filledQty(order.orderId).toString(), '0.001');
    assert.ok((h.live.store.streamState(link.id)?.resyncs ?? 0) >= 2);
    assert.equal(h.mock.wsAuthFailures, 0);
  });
});
