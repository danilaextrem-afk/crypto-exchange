/** The actual compliance gate and LIVE HTTP authorization must agree during an identity change. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { systemClock } from '../src/common/clock.ts';
import { silentLogger } from '../src/common/logger.ts';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import { base32Decode, hotp, totpStep } from '../src/security/totp.ts';
import { InMemoryTestGeoIpProvider, InMemoryTestKycProvider, InMemoryTestScreeningProvider } from './compliance-test-providers.ts';
import { http, json, jsonPost, register, signInWithTotp, startStack, waitLive } from './e2e-support.ts';
import type { TestUser } from './e2e-support.ts';
import { GATES_PATH, GATES_PUBLIC_KEY, gatesDoc, gatesReader, KEY } from './live-support.ts';
import { MockBybitV5 } from './mock-bybit-v5.ts';

test('a new KYC identity with stale screening blocks an in-flight LIVE amend until it is screened', { timeout: 10000 }, async (t) => {
  const feed = new FakeBybitServer({ deltaIntervalMs: 100 });
  const mock = new MockBybitV5();
  await mock.start();
  t.after(() => mock.stop());
  const feedUrl = await feed.start();
  t.after(() => feed.stop());
  mock.addKey(KEY);
  const kyc = new InMemoryTestKycProvider();
  const screening = new InMemoryTestScreeningProvider();
  const clock = { ...systemClock, now: () => Date.UTC(2026, 0, 15, 12, 0, 15) };
  const stack = await startStack(feedUrl, {
    ADMIN_EMAILS: 'live.integration@example.com', SERVER_SECRET: 'test-server-secret-'.padEnd(48, 'z'),
    LIVE_GATES_PUBLIC_KEY: GATES_PUBLIC_KEY, LIVE_GATES_FILE: GATES_PATH, LIVE_TRADING_ENABLED: 'true',
    LIVE_BYBIT_REST_URL: mock.url, LIVE_BYBIT_WS_URL: mock.wsUrl, LIVE_ALLOWED_SYMBOLS: 'BTCUSDT',
    COMPLIANCE_LIVE_ENABLED: 'true', COMPLIANCE_ALLOWED_COUNTRIES: 'AA',
    COMPLIANCE_MAX_ORDER_NOTIONAL: '1000', COMPLIANCE_MAX_DAILY_NOTIONAL: '2500', COMPLIANCE_MAX_ORDERS_PER_HOUR: '100',
    LIVE_MAX_ORDER_NOTIONAL: '100', LIVE_MAX_DAILY_NOTIONAL_PER_USER: '150', LIVE_MAX_DAILY_NOTIONAL_GLOBAL: '150',
  }, silentLogger, {
    clock, complianceProviders: { kyc, screening, geoIp: new InMemoryTestGeoIpProvider() },
    live: { readFile: gatesReader({ text: gatesDoc() }), priceReference: () => ({ price: '60000', observedAt: clock.now() }), venueTimeoutMs: 1000 },
  });
  t.after(() => stack.app.stop());
  await waitLive(stack);
  const mfa = async (user: TestUser) => {
    const setup = await http(stack, '/v1/me/mfa/setup', jsonPost({ password: user.password }, user.auth));
    assert.equal(setup.status, 200);
    const secret = setup.body.data.secret as string;
    const enabled = await http(stack, '/v1/me/mfa/enable', jsonPost({ code: hotp(base32Decode(secret), totpStep(clock.now()) - 1) }, user.auth));
    assert.equal(enabled.status, 200);
    return signInWithTotp(stack, user, secret, clock.now());
  };
  const admin = await mfa(await register(stack, { email: 'live.integration@example.com' }));
  assert.equal((await http(stack, '/v1/admin/live/flags/live_trading', json('PATCH', { enabled: true, password: admin.password }, admin.auth))).status, 200);
  const user = await mfa(await register(stack));
  const approve = async (level: 'L1' | 'L2') => {
    const start = await http(stack, '/v1/compliance/kyc/start', jsonPost({ level }, user.auth));
    assert.equal(start.status, 201, JSON.stringify(start.body));
    const delivery = kyc.delivery({ eventId: 'live-integration-' + level, providerRef: kyc.refOf(user.userId),
      status: 'APPROVED', level, country: 'AA', ageVerified: true, occurredAt: clock.now() }, { timestampSeconds: Math.floor(clock.now() / 1000) });
    const res = await http(stack, '/v1/compliance/webhooks/kyc', { method: 'POST', headers: { ...delivery.headers, 'content-type': 'application/json' }, body: delivery.rawBody });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  };
  await approve('L1');
  const docs = stack.app.compliance.consents.list(user.userId).map(d => ({ key: d.key, version: d.version }));
  assert.equal((await http(stack, '/v1/compliance/consents', jsonPost({ documents: docs }, user.auth))).status, 200);
  const linked = await http(stack, '/v1/live/links', jsonPost({ ...KEY, password: user.password }, user.auth));
  assert.equal(linked.status, 201, JSON.stringify(linked.body));
  const placed = await http(stack, '/v1/live/orders', jsonPost({ idempotencyKey: 'integration-clear-01', symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', qty: '0.001', price: '50000' }, user.auth));
  assert.equal(placed.status, 201, JSON.stringify(placed.body));
  const id = placed.body.data.order.orderId as string;
  const oldRef = kyc.refOf(user.userId);
  const store = stack.app.live.store;
  const old = store.order(user.userId, id)!;
  assert.equal(old.notional_estimate, '60');
  const venue = stack.app.live.venue;
  const normal = venue.getInstrument.bind(venue);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(r => { entered = r; });
  const resume = new Promise<void>(r => { release = r; });
  venue.getInstrument = async (...args) => { entered(); await resume; return normal(...args); };
  const amendCalls = () => mock.requests.filter(r => r.path === '/v5/order/amend').length;
  const before = amendCalls();
  const path = '/v1/live/orders/' + id;
  const pending = http(stack, path, json('PATCH', { qty: '0.0012' }, user.auth));
  try {
    await started;
    screening.failWith = new Error('screening unavailable');
    await approve('L2');
    assert.notEqual(kyc.refOf(user.userId), oldRef);
    assert.equal(stack.app.compliance.screening.get(user.userId)?.kycProviderRef, oldRef);
    release();
    const denied = await pending;
    assert.equal(denied.status, 403, JSON.stringify(denied.body));
    assert.equal(denied.body.error.code, 'LIVE_TRADING_CLOSED');
    assert.ok(denied.body.error.details.reasons.some((r: {code: string; compliance?: string[]}) => r.code === 'COMPLIANCE_DENIED' && r.compliance?.includes('ACCOUNT_UNDER_REVIEW')));
    assert.equal(amendCalls(), before);
    assert.equal(store.order(user.userId, id)?.notional_estimate, '60');
    assert.equal(store.dailyNotional(user.userId, 0).toString(), '60');
  } finally {
    release();
    venue.getInstrument = normal;
    screening.failWith = null;
    await pending.catch(() => undefined);
  }
  assert.equal(await stack.app.compliance.screening.rescreenDue(), 1);
  const allowed = await http(stack, path, json('PATCH', { qty: '0.0012' }, user.auth));
  assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
  assert.equal(amendCalls(), before + 1);
  assert.equal(store.order(user.userId, id)?.notional_estimate, '72');
  assert.equal(store.dailyNotional(user.userId, 0).toString(), '72');
});
