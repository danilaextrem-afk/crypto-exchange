/**
 * LIVE trading over HTTP:
 *  - default configuration: every /v1/live route is closed (403 with machine-readable reasons) and the
 *    adapter's HTTP transport and WebSocket factory are NEVER invoked;
 *  - LIVE admin flags need staff two-factor sign-in, the password again, and leave an audit entry;
 *  - with every gate opened in a test configuration (mock venue): key validation on link, IDOR,
 *    idempotency replay, per-user gates, and the venue secret never leaves the server (responses,
 *    logs, database plaintext).
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createLogger } from '../src/common/logger.ts';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import type { VenueTransport } from '../src/live-trading/bybit/transport.ts';
import { base32Decode, hotp, totpStep } from '../src/security/totp.ts';
import type { Stack, TestUser } from './e2e-support.ts';
import { http, jsonPost, register, startStack, waitLive } from './e2e-support.ts';
import { GATES_PATH, GATES_PUBLIC_KEY, gatesDoc, gatesReader, KEY } from './live-support.ts';
import { MockBybitV5 } from './mock-bybit-v5.ts';

const req = (stack: Stack, method: string, path: string, user: TestUser | null, body?: unknown) =>
  http(stack, path, { method, headers: { ...(user?.auth ?? {}), 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

/** Enrols TOTP (the current session stays password-only), returns the seed. */
async function enrolMfa(stack: Stack, user: TestUser): Promise<string> {
  const setup = await http(stack, '/v1/me/mfa/setup', jsonPost({ password: user.password }, user.auth));
  const res = await http(stack, '/v1/me/mfa/enable', jsonPost({ code: hotp(base32Decode(setup.body.data.secret as string), totpStep(Date.now()) - 1) }, user.auth));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return setup.body.data.secret as string;
}

/** Signs in again with password + TOTP: a session that itself carries the second factor. */
async function mfaSession(stack: Stack, user: TestUser, seed: string): Promise<TestUser> {
  const login = await http(stack, '/v1/auth/login', jsonPost({ email: user.email, password: user.password }));
  assert.equal(login.body.error.code, 'MFA_REQUIRED');
  const done = await http(stack, '/v1/auth/mfa', jsonPost({ challenge: login.body.error.details.challenge, code: hotp(base32Decode(seed), totpStep(Date.now())) }));
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const token = done.body.data.session.token as string;
  return { ...user, token, auth: { authorization: `Bearer ${token}` } };
}

async function withMfa(stack: Stack, user: TestUser): Promise<TestUser> {
  return mfaSession(stack, user, await enrolMfa(stack, user));
}

const ORDER_ID = 'live_ord_00000000-0000-0000-0000-000000000000';
const LINK_ID = 'live_lnk_00000000-0000-0000-0000-000000000000';
const LIVE_ROUTES: Array<[string, string, unknown?]> = [
  ['GET', '/v1/live/links'],
  ['POST', '/v1/live/links', { apiKey: KEY.apiKey, apiSecret: KEY.apiSecret, password: 'test-pass-1' }],
  ['GET', '/v1/live/oauth/authorize'],
  ['POST', '/v1/live/oauth/callback', { code: 'abcdefgh', state: 'abcdefghijklmnopqrstuvwx' }],
  ['GET', '/v1/live/balances'],
  ['GET', '/v1/live/positions'],
  ['GET', '/v1/live/orders'],
  ['POST', '/v1/live/orders', { idempotencyKey: 'idem-closed-01', symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', qty: '0.001', price: '50000' }],
  ['GET', `/v1/live/orders/${ORDER_ID}`],
  ['PATCH', `/v1/live/orders/${ORDER_ID}`, { price: '1' }],
  ['GET', '/v1/live/executions'],
];

describe('LIVE with the default configuration: closed, nothing sent', () => {
  let bybit: FakeBybitServer;
  let stack: Stack;
  let user: TestUser;
  const transportCalls: string[] = [];
  const wsCalls: string[] = [];
  before(async () => {
    bybit = new FakeBybitServer({ deltaIntervalMs: 100 });
    const spy: VenueTransport = async (r) => {
      transportCalls.push(r.url);
      throw new Error('the LIVE transport must not be called');
    };
    stack = await startStack(await bybit.start(), { ADMIN_EMAILS: 'live.admin@example.com' }, undefined, { live: { transport: spy, wsFactory: (url) => { wsCalls.push(url); throw new Error('no ws'); } } });
    await waitLive(stack);
    user = await register(stack);
  });
  after(async () => {
    await stack.app.stop();
    await bybit.stop();
  });

  it('every LIVE route answers 403 LIVE_TRADING_CLOSED with the reasons; the transport is never invoked', async () => {
    for (const [method, path, body] of LIVE_ROUTES) {
      const res = await req(stack, method, path, user, body);
      assert.equal(res.status, 403, `${method} ${path}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.error.code, 'LIVE_TRADING_CLOSED', `${method} ${path}`);
      const denied = (res.body.error.details.reasons as Array<{ code: string; compliance?: string[] }>).find((r) => r.code === 'COMPLIANCE_DENIED');
      assert.ok(denied?.compliance?.includes('LIVE_TRADING_DISABLED'), 'the default compliance wiring denies');
      const codes = (res.body.error.details.reasons as Array<{ code: string }>).map((r) => r.code);
      for (const expected of ['LIVE_ENV_DISABLED', 'GATES_FILE_MISSING', 'FLAG_LIVE_TRADING_OFF', 'STRONG_AUTH_REQUIRED', 'COMPLIANCE_DENIED']) assert.ok(codes.includes(expected), `${path}: ${expected}`);
    }
    // The background pass ran too (app.start): still nothing.
    await stack.app.live.tick();
    assert.deepEqual(transportCalls, []);
    assert.deepEqual(wsCalls, []);
  });

  it('without a session every LIVE route is 401', async () => {
    for (const [method, path, body] of [...LIVE_ROUTES, ['GET', '/v1/live/status'] as [string, string]]) assert.equal((await req(stack, method, path, null, body)).status, 401, path);
  });

  it('the status endpoint reports every closed gate, the six release gates, and no secrets', async () => {
    const res = await req(stack, 'GET', '/v1/live/status', user);
    assert.equal(res.status, 200);
    assert.equal(res.body.data.open, false);
    assert.equal(res.body.data.global.open, false);
    assert.deepEqual(res.body.data.global.releaseGates.map((g: { gate: string; passed: boolean }) => `${g.gate}:${g.passed}`), ['technical:false', 'security:false', 'financial:false', 'integration:false', 'legal:false', 'operations:false']);
    assert.equal(res.body.data.access.broker_oauth.available, false);
    assert.equal(res.body.data.link, null);
  });

  it('unlinking an unknown link is 404 (and sends nothing)', async () => {
    assert.equal((await req(stack, 'DELETE', `/v1/live/links/${LINK_ID}`, user, { password: user.password })).status, 404);
    // Cancel is risk-reducing and not gated, but only for an order that exists and is one's own.
    assert.equal((await req(stack, 'POST', `/v1/live/orders/${ORDER_ID}/cancel`, user)).status, 404);
    assert.equal((await req(stack, 'POST', `/v1/live/links/${LINK_ID}/cancel-all`, user)).status, 404);
    assert.deepEqual(transportCalls, []);
  });

  it('no deposit / withdrawal / transfer route exists under /v1/live', async () => {
    for (const path of ['/v1/live/deposits', '/v1/live/withdrawals', '/v1/live/withdraw', '/v1/live/transfers', '/v1/live/wallet']) {
      assert.equal((await req(stack, 'POST', path, user, {})).status, 404, path);
    }
  });

  it('LIVE flags: staff only, two-factor sign-in, password again, audit entry; the DEMO flag list is unchanged', async () => {
    const admin = await register(stack, { email: 'live.admin@example.com' });
    // A non-staff account is refused like on every admin route (the admin API is not revealed to it).
    assert.ok([403, 404].includes((await req(stack, 'PATCH', '/v1/admin/live/flags/live_trading', user, { enabled: true, password: user.password })).status));
    assert.equal((await req(stack, 'PATCH', '/v1/admin/live/flags/live_trading', admin, { enabled: true, password: admin.password })).body.error.code, 'MFA_SETUP_REQUIRED');
    const seed = await enrolMfa(stack, admin);
    // Enrolled but this session is password-only: refused.
    assert.equal((await req(stack, 'PATCH', '/v1/admin/live/flags/live_trading', admin, { enabled: true, password: admin.password })).body.error.details.reason, 'STRONG_AUTH_REQUIRED');
    const strongAdmin = await mfaSession(stack, admin, seed);
    Object.assign(admin, strongAdmin);
    assert.equal((await req(stack, 'PATCH', '/v1/admin/live/flags/live_trading', admin, { enabled: true })).status, 400);
    assert.notEqual((await req(stack, 'PATCH', '/v1/admin/live/flags/live_trading', admin, { enabled: true, password: 'wrong-password' })).status, 200);
    assert.equal((await req(stack, 'GET', '/v1/admin/live/flags', admin)).body.data.items.find((f: { key: string }) => f.key === 'live_trading').enabled, false);
    const ok = await req(stack, 'PATCH', '/v1/admin/live/flags/live_trading', admin, { enabled: true, password: admin.password });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.data.items.find((f: { key: string }) => f.key === 'live_trading').enabled, true);
    const events = await req(stack, 'GET', '/v1/admin/security-events?event=admin.flag_changed', admin);
    assert.ok(events.body.data.items.some((e: { details: { flag?: string } }) => e.details.flag === 'live_trading'));
    assert.ok(!(await req(stack, 'GET', '/v1/admin/flags', admin)).body.data.items.some((f: { key: string }) => f.key.startsWith('live')));
    // The flag alone opens nothing.
    const status = await req(stack, 'GET', '/v1/live/status', user);
    assert.equal(status.body.data.open, false);
    assert.ok(!status.body.data.global.reasons.some((r: { code: string }) => r.code === 'FLAG_LIVE_TRADING_OFF'));
    assert.deepEqual(transportCalls, []);
  });
});

describe('LIVE with every gate open (test configuration, mock venue)', () => {
  let bybit: FakeBybitServer;
  let mock: MockBybitV5;
  let stack: Stack;
  let alice: TestUser;
  let bob: TestUser;
  const logs: string[] = [];
  const bodies: string[] = [];
  const compliance = { allowed: true, derivativesAllowed: true };
  const gatesState: { text: string | null } = { text: gatesDoc() };
  let admin: TestUser;
  let bobSeed = '';
  before(async () => {
    bybit = new FakeBybitServer({ deltaIntervalMs: 100 });
    mock = new MockBybitV5();
    await mock.start();
    mock.addKey(KEY);
    mock.addKey({ apiKey: 'WITHDRAWKEY12345', apiSecret: 'WITHDRAWSECRET1234567890', permissions: { Spot: ['SpotTrade'], Wallet: ['AccountTransfer', 'Withdraw'] } });
    mock.addKey({ apiKey: 'OPENIPKEY1234567', apiSecret: 'OPENIPSECRET1234567890', ips: ['*'] });
    mock.addKey({ apiKey: 'EARNKEY123456789', apiSecret: 'EARNSECRET12345678901', permissions: { Spot: ['SpotTrade'], Earn: ['Earn'] } });
    stack = await startStack(
      await bybit.start(),
      { ADMIN_EMAILS: 'gate.admin@example.com', SERVER_SECRET: 'test-server-secret-'.padEnd(48, 'z'), LIVE_GATES_PUBLIC_KEY: GATES_PUBLIC_KEY, LIVE_TRADING_ENABLED: 'true', LIVE_BYBIT_REST_URL: mock.url, LIVE_BYBIT_WS_URL: mock.wsUrl, LIVE_GATES_FILE: GATES_PATH, LIVE_ALLOWED_SYMBOLS: 'BTCUSDT' },
      createLogger({ level: 'debug', sink: (line) => logs.push(line) }),
      { live: { readFile: gatesReader(gatesState), compliance: { evaluate: (_u: string, action: 'live.link_account' | 'live.trade_spot' | 'live.trade_derivatives') => ((compliance.allowed && (action !== 'live.trade_derivatives' || compliance.derivativesAllowed)) ? { allowed: true as const, action, evaluatedAt: Date.now() } : { allowed: false as const, action, evaluatedAt: Date.now(), reasons: ['KYC_NOT_STARTED' as const, 'SANCTIONS_MATCH' as const] }) }, venueTimeoutMs: 1_000, streamTiming: { reconnect: { baseMs: 50, maxMs: 200 } } } },
    );
    await waitLive(stack);
    admin = await withMfa(stack, await register(stack, { email: 'gate.admin@example.com' }));
    assert.equal((await req(stack, 'PATCH', '/v1/admin/live/flags/live_trading', admin, { enabled: true, password: admin.password })).status, 200);
    alice = await register(stack);
    bob = await register(stack);
  });
  after(async () => {
    await stack.app.stop();
    await mock.stop();
    await bybit.stop();
  });

  const call = async (method: string, path: string, user: TestUser | null, body?: unknown) => {
    const res = await req(stack, method, path, user, body);
    bodies.push(JSON.stringify(res.body));
    return res;
  };

  it('per-user gate: a session without a second factor stays closed, even with TOTP enrolled', async () => {
    bobSeed = await enrolMfa(stack, bob);
    const res = await call('GET', '/v1/live/orders', bob);
    assert.ok(res.body.error.details.reasons.some((r: { code: string }) => r.code === 'STRONG_AUTH_REQUIRED'));
  });

  it('a session opened with a RECOVERY code does not satisfy the second-factor requirement', async () => {
    const carol = await register(stack);
    const setup = await http(stack, '/v1/me/mfa/setup', jsonPost({ password: carol.password }, carol.auth));
    const enabled = await http(stack, '/v1/me/mfa/enable', jsonPost({ code: hotp(base32Decode(setup.body.data.secret as string), totpStep(Date.now()) - 1) }, carol.auth));
    const recovery = (enabled.body.data.recoveryCodes as string[])[0];
    const login = await http(stack, '/v1/auth/login', jsonPost({ email: carol.email, password: carol.password }));
    const done = await http(stack, '/v1/auth/mfa', jsonPost({ challenge: login.body.error.details.challenge, code: recovery }));
    assert.equal(done.status, 200, JSON.stringify(done.body));
    const viaRecovery = { ...carol, auth: { authorization: `Bearer ${done.body.data.session.token as string}` } };
    const res = await call('GET', '/v1/live/orders', viaRecovery);
    assert.ok(res.body.error.details.reasons.some((r: { code: string }) => r.code === 'STRONG_AUTH_REQUIRED'));
    const viaTotp = await mfaSession(stack, carol, setup.body.data.secret as string);
    const ok = await call('GET', '/v1/live/orders', viaTotp);
    assert.ok(!ok.body.error.details.reasons.some((r: { code: string }) => r.code === 'STRONG_AUTH_REQUIRED'));
  });

  it('per-user gate: without two-factor sign-in or passkey the account stays closed', async () => {
    const res = await call('GET', '/v1/live/orders', alice);
    assert.equal(res.status, 403);
    assert.deepEqual(res.body.error.details.reasons.map((r: { code: string }) => r.code).sort(), ['ACCOUNT_NOT_LINKED', 'STRONG_AUTH_REQUIRED']);
  });

  it('keys with withdrawal/transfer permission, without IP restriction or with non-trading permissions are rejected', async () => {
    alice = await withMfa(stack, alice);
    bob = await mfaSession(stack, bob, bobSeed);
    const w = await call('POST', '/v1/live/links', alice, { apiKey: 'WITHDRAWKEY12345', apiSecret: 'WITHDRAWSECRET1234567890', password: alice.password });
    assert.equal(w.status, 422);
    assert.equal(w.body.error.code, 'VENUE_KEY_REJECTED');
    assert.ok(w.body.error.details.problems.includes('WITHDRAW_OR_TRANSFER_PERMISSION'));
    const ip = await call('POST', '/v1/live/links', alice, { apiKey: 'OPENIPKEY1234567', apiSecret: 'OPENIPSECRET1234567890', password: alice.password });
    assert.ok(ip.body.error.details.problems.includes('NO_IP_RESTRICTION'));
    const earn = await call('POST', '/v1/live/links', alice, { apiKey: 'EARNKEY123456789', apiSecret: 'EARNSECRET12345678901', password: alice.password });
    assert.ok(earn.body.error.details.problems.includes('FORBIDDEN_PERMISSION'));
    assert.equal(stack.app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM live_venue_links')?.n, 0);
  });

  it('links a trade-only, IP-bound key; the password is re-checked; the secret is never returned', async () => {
    assert.notEqual((await call('POST', '/v1/live/links', alice, { apiKey: KEY.apiKey, apiSecret: KEY.apiSecret, password: 'wrong-password' })).status, 201);
    const res = await call('POST', '/v1/live/links', alice, { apiKey: KEY.apiKey, apiSecret: KEY.apiSecret, password: alice.password });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.data.link.keyHint, KEY.apiKey.slice(-4));
    assert.equal(res.body.data.link.canTrade, true);
    const status = await call('GET', '/v1/live/status', alice);
    assert.equal(status.body.data.open, true, JSON.stringify(status.body.data));
  });

  it('places an order, replays the idempotency key, and keeps other users out (IDOR)', async () => {
    const order = { idempotencyKey: 'idem-http-0001', symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', qty: '0.001', price: '50000' };
    const first = await call('POST', '/v1/live/orders', alice, order);
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.data.mode, 'LIVE');
    assert.equal(first.body.data.order.state, 'ACKED');
    const replay = await call('POST', '/v1/live/orders', alice, order);
    assert.equal(replay.status, 200);
    assert.equal(replay.body.data.replayed, true);
    assert.equal(replay.body.data.order.orderId, first.body.data.order.orderId);
    assert.equal(mock.requests.filter((r) => r.path === '/v5/order/create').length, 1);
    const id = first.body.data.order.orderId as string;
    // Bob (MFA on, compliant, but no link) — and then with his own link — never sees Alice's order.
    mock.addKey({ apiKey: 'BOBKEY1234567890', apiSecret: 'BOBSECRET123456789012' });
    assert.equal((await call('POST', '/v1/live/links', bob, { apiKey: 'BOBKEY1234567890', apiSecret: 'BOBSECRET123456789012', password: bob.password })).status, 201);
    assert.equal((await call('GET', `/v1/live/orders/${id}`, bob)).status, 404);
    assert.equal((await call('POST', `/v1/live/orders/${id}/cancel`, bob)).status, 404);
    assert.equal((await call('PATCH', `/v1/live/orders/${id}`, bob, { price: '49000' })).status, 404);
    assert.equal((await call('GET', '/v1/live/orders', bob)).body.data.items.length, 0);
    const aliceLink = (await call('GET', '/v1/live/links', alice)).body.data.items[0].linkId as string;
    assert.equal((await call('DELETE', `/v1/live/links/${aliceLink}`, bob, { password: bob.password })).status, 404);
    assert.equal((await call('POST', `/v1/live/links/${aliceLink}/cancel-all`, bob)).status, 404);
    const own = await call('GET', `/v1/live/orders/${id}`, alice);
    assert.equal(own.status, 200);
    assert.deepEqual(own.body.data.events.map((e: { to_state: string }) => e.to_state).slice(0, 3), ['CREATED', 'SENT', 'ACKED']);
  });

  it('balances are venue-reported with timestamps', async () => {
    const res = await call('GET', '/v1/live/balances', alice);
    assert.equal(res.status, 200);
    assert.equal(res.body.data.items[0].source, 'venue-reported');
    assert.equal(res.body.data.items[0].coin, 'USDT');
    assert.ok(res.body.data.items[0].fetchedAt > 0);
  });

  it('compliance turning to DENY closes LIVE on the very next request', async () => {
    compliance.allowed = false;
    try {
      const res = await call('GET', '/v1/live/orders', alice);
      assert.equal(res.status, 403);
      const denied = res.body.error.details.reasons.find((r: { code: string }) => r.code === 'COMPLIANCE_DENIED');
      // The compliance layer's public reasons pass through; AML reasons collapse (no tipping off).
      assert.deepEqual(denied.compliance, ['KYC_NOT_STARTED', 'ACCOUNT_UNDER_REVIEW']);
    } finally {
      compliance.allowed = true;
    }
  });

  it('rechecks compliance and expired session after instrument validation before LIVE writes', { timeout: 5000 }, async () => {
    const venue = stack.app.live.venue;
    const normal = venue.getInstrument.bind(venue);
    const pause = () => {
      let entered!: () => void;
      let release!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; });
      const resume = new Promise<void>(resolve => { release = resolve; });
      venue.getInstrument = async (...args) => { entered(); await resume; return normal(...args); };
      return { started, release };
    };
    const placements = mock.requests.filter(r => r.path === '/v5/order/create').length;
    const first = pause();
    try {
      const order = { idempotencyKey: 'idem-after-gate', symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', qty: '0.001', price: '50000' };
      const pending = call('POST', '/v1/live/orders', alice, order);
      await first.started;
      compliance.allowed = false;
      first.release();
      const denied = await pending;
      assert.equal(denied.status, 403, JSON.stringify(denied.body));
      assert.equal(denied.body.error.code, 'LIVE_TRADING_CLOSED');
      assert.equal(stack.app.live.store.orderByIdempotency(alice.userId, order.idempotencyKey), undefined);
      assert.equal(mock.requests.filter(r => r.path === '/v5/order/create').length, placements);
    } finally {
      first.release();
      compliance.allowed = true;
      venue.getInstrument = normal;
    }

    // Create an owned order for Bob, then expire his strong session during amend.
    const opened = await call('POST', '/v1/live/orders', bob, { idempotencyKey: 'idem-bob-amend', symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', qty: '0.001', price: '50000' });
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    const id = opened.body.data.order.orderId as string;
    const old = stack.app.live.store.order(bob.userId, id)!;
    const amendments = mock.requests.filter(r => r.path === '/v5/order/amend').length;
    const second = pause();
    try {
      const pending = call('PATCH', '/v1/live/orders/' + id, bob, { qty: '0.0012' });
      await second.started;
      stack.app.db.run('UPDATE sessions SET expires_at = 0 WHERE user_id = ?', bob.userId);
      second.release();
      const refused = await pending;
      assert.equal(refused.status, 403, JSON.stringify(refused.body));
      assert.ok(refused.body.error.details.reasons.some((r: {code: string}) => r.code === 'STRONG_AUTH_REQUIRED'));
      assert.equal(mock.requests.filter(r => r.path === '/v5/order/amend').length, amendments);
      assert.equal(stack.app.live.store.order(bob.userId, id)?.notional_estimate, old.notional_estimate);
    } finally {
      second.release();
      venue.getInstrument = normal;
    }
  });

  it('derivatives amendments use derivatives compliance, not spot compliance', async () => {
    const link = stack.app.live.store.activeLink(alice.userId)!;
    const row = stack.app.live.store.insertOrder({ userId: alice.userId, linkId: link.id, idempotencyKey: 'idem-linear-only', requestHash: 'fixture', orderLinkId: 'vx-linear-fixture', category: 'linear', symbol: 'BTCUSDT', side: 'BUY', orderType: 'LIMIT', qty: '0.001', price: '50000', timeInForce: 'GTC', notional: '60' });
    const sent = stack.app.live.store.transition(row, 'SENT', 'sending', 'api');
    const acked = stack.app.live.store.transition(sent, 'ACKED', 'ack', 'venue_rest');
    compliance.derivativesAllowed = false;
    try {
      const denied = await call('PATCH', '/v1/live/orders/' + row.id, alice, { price: '49000' });
      assert.equal(denied.status, 403, JSON.stringify(denied.body));
      assert.ok(denied.body.error.details.reasons.some((r: { code: string }) => r.code === 'COMPLIANCE_DENIED'));
    } finally {
      compliance.derivativesAllowed = true;
      stack.app.live.store.transition(acked, 'CANCELLED', 'fixture_cleanup', 'api');
    }
  });

  it('the secret never appears in responses, logs or the database in plaintext; unlink wipes it', async () => {
    for (const secret of [KEY.apiSecret, 'BOBSECRET123456789012', 'WITHDRAWSECRET1234567890']) {
      assert.ok(!bodies.some((b) => b.includes(secret)), 'response');
      assert.ok(!logs.some((l) => l.includes(secret)), 'log');
    }
    const dump = (): string => {
      const tables = stack.app.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").map((t) => t.name);
      return tables.map((t) => JSON.stringify(stack.app.db.all(`SELECT * FROM "${t.replace(/"/g, '')}"`))).join('\n');
    };
    assert.ok(!dump().includes(KEY.apiSecret));
    const link = (await call('GET', '/v1/live/links', alice)).body.data.items[0];
    const sealed = stack.app.db.get<{ sealed_credentials: string }>('SELECT sealed_credentials FROM live_venue_links WHERE id = ?', link.linkId)?.sealed_credentials;
    assert.match(sealed ?? '', /^v1\./);
    // Open orders block unlinking (their fills would be lost); cancel all, then unlink.
    const blocked = await call('DELETE', `/v1/live/links/${link.linkId}`, alice, { password: alice.password });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error.code, 'LIVE_OPEN_ORDERS');
    assert.ok(blocked.body.error.details.orders.length >= 1);
    const deletion = await call('POST', '/v1/me/delete', alice, { password: alice.password });
    assert.equal(deletion.status, 409);
    assert.equal(deletion.body.error.code, 'LIVE_OPEN_ORDERS');
    assert.equal((await call('GET', '/v1/live/status', alice)).body.data.link.linkId, link.linkId);
    const cancelled = await call('POST', `/v1/live/links/${link.linkId}/cancel-all`, alice);
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.ok(cancelled.body.data.results.every((r: { state: string }) => r.state === 'CANCELLED'));
    assert.equal((await call('DELETE', `/v1/live/links/${link.linkId}`, alice, { password: alice.password })).status, 200);
    const row = stack.app.db.get<{ sealed_credentials: string | null; status: string }>('SELECT sealed_credentials, status FROM live_venue_links WHERE id = ?', link.linkId);
    assert.equal(row?.sealed_credentials, null);
    assert.equal(row?.status, 'UNLINKED');
    assert.ok(!dump().includes(sealed ?? 'x'));
    assert.equal((await call('GET', '/v1/live/orders', alice)).body.error.details.reasons[0].code, 'ACCOUNT_NOT_LINKED');
    assert.equal((await call('POST', '/v1/me/delete', alice, { password: alice.password })).status, 200);
  });
});
