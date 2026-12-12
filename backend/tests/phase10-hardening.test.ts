/**
 * Phase 10 (batch 2) — hardening found by the independent audit. Real code, real SQLite, real HTTP.
 *
 *  1. X-Forwarded-For: a forged leftmost entry must not give a client a fresh rate-limit bucket.
 *  2. Failed password re-checks (change password, delete account) are counted and lock.
 *  3. Login lockouts survive a restart (they used to live in memory only).
 *  4. Devices: list / end own sessions, never somebody else's.
 *  5. The audit trail records trading actions and account reset, without secrets.
 *  6. Suspicious-traffic monitor.
 *  7. Metrics, readiness with the database check.
 *  8. Incident notices (webhook), through the outbound allow-list.
 *  9. Configuration of the new settings.
 * 10. SQL: every statement is parameterised; the few dynamic ones are the reviewed list.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { AccountsService } from '../src/accounts/accounts-service.ts';
import { outboundRules } from '../src/app.ts';
import { ManualClock, systemClock } from '../src/common/clock.ts';
import type { Clock } from '../src/common/clock.ts';
import { AppError, ConfigError } from '../src/common/errors.ts';
import { silentLogger } from '../src/common/logger.ts';
import { clientIp } from '../src/common/net.ts';
import { OutboundHttp } from '../src/common/outbound-http.ts';
import { loadConfig } from '../src/config/config.ts';
import type { AuthConfig } from '../src/config/config.ts';
import { openDatabase } from '../src/db/database.ts';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import { HealthWatcher } from '../src/ops/health-watcher.ts';
import { IncidentNotifier } from '../src/ops/incidents.ts';
import { Metrics, routeGroup } from '../src/ops/metrics.ts';
import { AuditLog } from '../src/security/audit-log.ts';
import { SecurityMonitor, hasSignature } from '../src/security/security-monitor.ts';
import { ServerSecrets } from '../src/security/server-secrets.ts';
import { http, jsonPost, register, startStack, waitFor, waitLive } from './e2e-support.ts';
import type { Stack } from './e2e-support.ts';

const MINUTE = 60_000;
const HOUR = 3_600_000;
const PASSWORD = 'test-pass-1';
const OPS = 'full-ops-token-for-tests-only-0123456789abcdef';
const OPS_READ = 'read-ops-token-for-tests-only-0123456789abcdef';

function authConfig(overrides: Partial<AuthConfig> = {}): AuthConfig {
  return { scryptCost: 10, sessionTtlMs: 10 * HOUR, webCookieSecure: true, rateLimit: { capacity: 10, perMinute: 10 }, maxLoginFailures: 5, lockoutMs: 15 * MINUTE, registrationsPerIpPerDay: 20, ...overrides };
}

function fakeRequest(headers: Record<string, string>, remote = '10.0.0.1'): IncomingMessage {
  return { headers, socket: { remoteAddress: remote } } as unknown as IncomingMessage;
}

async function rejects429(promise: Promise<unknown>): Promise<AppError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof AppError, 'an AppError is expected');
    assert.equal(error.httpStatus, 429);
    return error;
  }
  assert.fail('expected 429');
}

async function rejects401(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof AppError);
    assert.equal(error.httpStatus, 401);
    return;
  }
  assert.fail('expected 401');
}

describe('1. client address behind a proxy (X-Forwarded-For)', () => {
  it('legacy mode (hops 0) takes the leftmost entry: a client can choose its own address', () => {
    const req = fakeRequest({ 'x-forwarded-for': '1.2.3.4, 203.0.113.9' });
    assert.equal(clientIp(req, true), '1.2.3.4');
  });

  it('hops=1 takes the entry the proxy appended and ignores whatever the client put before it', () => {
    for (const forged of ['1.2.3.4', '9.9.9.9, 8.8.8.8', '::1']) {
      assert.equal(clientIp(fakeRequest({ 'x-forwarded-for': `${forged}, 203.0.113.9` }), true, 1), '203.0.113.9');
    }
  });

  it('hops=2 skips the outer proxy as well', () => {
    assert.equal(clientIp(fakeRequest({ 'x-forwarded-for': 'forged, 198.51.100.7, 172.16.0.5' }), true, 2), '198.51.100.7');
  });

  it('a header shorter than the chain means the request skipped a proxy: the TCP peer is used', () => {
    assert.equal(clientIp(fakeRequest({ 'x-forwarded-for': '203.0.113.9' }, '10.1.1.1'), true, 2), '10.1.1.1');
  });

  it('garbage and oversized entries are ignored; without trust the header is ignored entirely', () => {
    assert.equal(clientIp(fakeRequest({ 'x-forwarded-for': 'not an ip' }, '10.2.2.2'), true, 1), '10.2.2.2');
    assert.equal(clientIp(fakeRequest({ 'x-forwarded-for': '1'.repeat(80) }, '10.2.2.2'), true), '10.2.2.2');
    assert.equal(clientIp(fakeRequest({ 'x-forwarded-for': '1.2.3.4' }, '10.3.3.3'), false), '10.3.3.3');
  });
});

describe('1b. the rate limiter over real HTTP behind a proxy', () => {
  let bybit: FakeBybitServer;
  let feedUrl: string;
  const stacks: Stack[] = [];
  before(async () => {
    bybit = new FakeBybitServer({ deltaIntervalMs: 200 });
    feedUrl = await bybit.start();
  });
  after(async () => {
    for (const stack of stacks) await stack.app.stop();
    await bybit.stop();
  });

  /** 12 login attempts; the attacker puts a NEW forged address first each time, the "proxy" appends the real one. */
  async function attack(env: Record<string, string>): Promise<number[]> {
    const stack = await startStack(feedUrl, { TRUST_PROXY: 'true', AUTH_RATE_LIMIT_BURST: '5', AUTH_RATE_LIMIT_PER_MIN: '1', ...env });
    stacks.push(stack);
    const statuses: number[] = [];
    for (let i = 0; i < 12; i += 1) {
      const res = await http(stack, '/v1/auth/login', jsonPost({ email: 'nobody@example.com', password: 'whatever-1' }, { 'x-forwarded-for': `198.51.100.${i + 1}, 203.0.113.50` }));
      statuses.push(res.status);
    }
    return statuses;
  }

  it('DEFECT (old behaviour, hops 0): every forged address gets a fresh bucket, nothing is ever limited', async () => {
    const statuses = await attack({});
    assert.ok(!statuses.includes(429), `no request was limited: ${statuses.join(',')}`);
  });

  it('TRUST_PROXY_HOPS=1: the same attack is stopped after the burst', async () => {
    const statuses = await attack({ TRUST_PROXY_HOPS: '1' });
    assert.equal(statuses.filter((s) => s === 429).length, 7, `5 allowed, 7 limited: ${statuses.join(',')}`);
    assert.deepEqual(statuses.slice(0, 5), [401, 401, 401, 401, 401]);
  });
});

describe('2. failed password re-checks lock (change password, delete account)', () => {
  async function setup() {
    const clock = new ManualClock();
    const db = openDatabase(':memory:');
    const secrets = new ServerSecrets(db, 's'.repeat(40));
    const audit = new AuditLog({ db, clock, secrets });
    const accounts = new AccountsService({ db, config: authConfig(), clock, logger: silentLogger, security: { email: loadConfig({ EMAIL_VERIFICATION: 'off' }).email, sender: { name: 'none', send: async () => undefined }, secrets, audit } });
    const registered = await accounts.register({ email: 'victim@example.com', password: PASSWORD, displayName: undefined }, 'test', '203.0.113.1');
    const auth = accounts.authenticate(registered.session.token);
    assert.ok(auth);
    return { clock, db, accounts, audit, auth };
  }

  it('DEFECT on the old code: 100 guesses at the current password were all answered', async () => {
    const { accounts, auth } = await setup();
    for (let i = 0; i < 5; i += 1) await rejects401(accounts.changePassword(auth, `wrong-${i}-pass`, 'new-strong-pass-9'));
    // From the 6th attempt on the check is locked, EVEN with the right password.
    const locked = await rejects429(accounts.changePassword(auth, PASSWORD, 'new-strong-pass-9'));
    assert.ok(Number(locked.details?.retryAfterMs) > 0);
  });

  it('delete-account shares the counter, so the two endpoints are not two separate oracles', async () => {
    const { accounts, auth } = await setup();
    for (let i = 0; i < 3; i += 1) await rejects401(accounts.changePassword(auth, `wrong-${i}-pass`, 'new-strong-pass-9'));
    for (let i = 0; i < 2; i += 1) await rejects401(accounts.deleteAccount(auth.userId, `wrong-${i}-pass`));
    await rejects429(accounts.deleteAccount(auth.userId, PASSWORD));
    assert.equal(accounts.getUser(auth.userId).email, 'victim@example.com', 'the account was not deleted');
  });

  it('the lock ends after LOGIN_LOCKOUT_MS; a right password then works and clears the counter', async () => {
    const { clock, accounts, auth } = await setup();
    for (let i = 0; i < 5; i += 1) await rejects401(accounts.changePassword(auth, `wrong-${i}-pass`, 'new-strong-pass-9'));
    await rejects429(accounts.changePassword(auth, PASSWORD, 'new-strong-pass-9'));
    clock.advance(15 * MINUTE + 1);
    await accounts.changePassword(auth, PASSWORD, 'new-strong-pass-9');
    // Counter cleared: four more wrong guesses do not lock again.
    for (let i = 0; i < 4; i += 1) await rejects401(accounts.changePassword(auth, `wrong-${i}-pass`, 'another-strong-9'));
  });

  it('logging in with the right password still works while the re-check is locked', async () => {
    const { accounts, auth } = await setup();
    for (let i = 0; i < 5; i += 1) await rejects401(accounts.changePassword(auth, `wrong-${i}-pass`, 'new-strong-pass-9'));
    const login = await accounts.login({ email: 'victim@example.com', password: PASSWORD }, 'test', '203.0.113.2');
    assert.ok(accounts.authenticate(login.session.token));
  });

  it('failures and the lock are written to the audit trail without the password', async () => {
    const { db, accounts, audit, auth } = await setup();
    for (let i = 0; i < 5; i += 1) await rejects401(accounts.changePassword(auth, `wrong-${i}-pass`, 'new-strong-pass-9', '203.0.113.3'));
    await rejects429(accounts.changePassword(auth, PASSWORD, 'new-strong-pass-9', '203.0.113.3'));
    assert.equal(audit.recent({ limit: 20, event: 'auth.reauth_failed' }).length, 5);
    assert.equal(audit.recent({ limit: 20, event: 'auth.reauth_locked' }).length, 1);
    const everything = JSON.stringify(db.all('SELECT * FROM audit_log'));
    assert.ok(!everything.includes('wrong-') && !everything.includes(PASSWORD) && !everything.includes('203.0.113.3'));
  });

  it('another account is not affected', async () => {
    const { accounts, auth } = await setup();
    const other = await accounts.register({ email: 'other@example.com', password: PASSWORD, displayName: undefined }, 'test', '203.0.113.9');
    const otherAuth = accounts.authenticate(other.session.token);
    assert.ok(otherAuth);
    for (let i = 0; i < 5; i += 1) await rejects401(accounts.changePassword(auth, `wrong-${i}-pass`, 'new-strong-pass-9'));
    await accounts.changePassword(otherAuth, PASSWORD, 'new-strong-pass-9');
  });
});

describe('3. login lockouts survive a restart', () => {
  it('DEFECT on the old code: a restart gave the attacker a fresh set of attempts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vx-lock-'));
    const path = join(dir, 'lock.db');
    const clock = new ManualClock();
    let db = openDatabase(path);
    let accounts = new AccountsService({ db, config: authConfig(), clock, logger: silentLogger });
    await accounts.register({ email: 'persist@example.com', password: PASSWORD, displayName: undefined }, 'test', '203.0.113.1');
    for (let i = 0; i < 5; i += 1) await rejects401(accounts.login({ email: 'persist@example.com', password: `wrong-${i}-pass` }, 'test', '198.51.100.1'));
    await rejects429(accounts.login({ email: 'persist@example.com', password: PASSWORD }, 'test', '198.51.100.1'));
    db.close();

    // "Restart": a new process, the same database file.
    db = openDatabase(path);
    accounts = new AccountsService({ db, config: authConfig(), clock, logger: silentLogger });
    await rejects429(accounts.login({ email: 'persist@example.com', password: PASSWORD }, 'test', '198.51.100.1'));
    // Somebody else from another address is not locked out by it.
    assert.ok((await accounts.login({ email: 'persist@example.com', password: PASSWORD }, 'test', '203.0.113.77')).session.token);
    clock.advance(15 * MINUTE + 1);
    assert.ok((await accounts.login({ email: 'persist@example.com', password: PASSWORD }, 'test', '198.51.100.1')).session.token);
    db.close();
  });

  it('the table holds neither e-mail addresses nor IP addresses', async () => {
    const db = openDatabase(':memory:');
    const accounts = new AccountsService({ db, config: authConfig(), clock: new ManualClock(), logger: silentLogger });
    await rejects401(accounts.login({ email: 'secret.person@example.com', password: 'wrong-pass-1' }, 'test', '198.51.100.55'));
    const dump = JSON.stringify(db.all('SELECT * FROM auth_failures'));
    assert.ok(!dump.includes('secret.person') && !dump.includes('198.51.100.55') && !dump.includes('example.com'));
    assert.equal(db.all('SELECT * FROM auth_failures').length, 2, 'one pair counter and one e-mail counter');
  });

  it('finished counters are purged, active ones are kept, and the table is bounded', async () => {
    const clock = new ManualClock();
    const db = openDatabase(':memory:');
    const accounts = new AccountsService({ db, config: authConfig(), clock, logger: silentLogger });
    await rejects401(accounts.login({ email: 'old@example.com', password: 'wrong-pass-1' }, 'test', '198.51.100.1'));
    clock.advance(20 * MINUTE);
    await rejects401(accounts.login({ email: 'new@example.com', password: 'wrong-pass-1' }, 'test', '198.51.100.1'));
    assert.equal(accounts.purgeFailures(), 2, 'the two counters of the old attempt');
    assert.equal(db.all('SELECT * FROM auth_failures').length, 2, 'the two counters of the recent attempt remain');
  });

  it('purgeSessions removes expired and aged-out sessions of everybody, not only of one user', async () => {
    const clock = new ManualClock();
    const db = openDatabase(':memory:');
    const accounts = new AccountsService({ db, config: authConfig({ sessionMaxAgeMs: 20 * HOUR }), clock, logger: silentLogger });
    await accounts.register({ email: 'a@example.com', password: PASSWORD, displayName: undefined }, 'test');
    await accounts.register({ email: 'b@example.com', password: PASSWORD, displayName: undefined }, 'test');
    clock.advance(11 * HOUR);
    assert.equal(accounts.purgeSessions(), 2, 'both initial sessions expired (10 h TTL), of two different users');
    const fresh = await accounts.login({ email: 'a@example.com', password: PASSWORD }, 'test', '203.0.113.1');
    assert.equal(accounts.purgeSessions(), 0, 'a live session is kept');
    assert.ok(accounts.authenticate(fresh.session.token));
    clock.advance(10 * HOUR); // 21 h since login: past SESSION_MAX_AGE (20 h) although TTL would not have ended yet if it slid
    assert.equal(accounts.purgeSessions(), 1);
  });
});

describe('4-9. over HTTP', () => {
  let bybit: FakeBybitServer;
  let stack: Stack;
  before(async () => {
    bybit = new FakeBybitServer({ deltaIntervalMs: 50 });
    stack = await startStack(await bybit.start(), { OPS_TOKEN: OPS, OPS_READONLY_TOKEN: OPS_READ, SERVER_SECRET: 's'.repeat(40) });
    await waitLive(stack);
  });
  after(async () => {
    await stack.app.stop();
    await bybit.stop();
  });
  const ops = (token = OPS) => ({ authorization: `Bearer ${token}` });
  const audit = async (event: string) => (await http(stack, `/v1/ops/audit?event=${event}&limit=50`, { headers: ops() })).body.data.items as Array<{ userId: string | null; details: Record<string, unknown> }>;

  describe('4. devices (own sessions)', () => {
    it('lists the account\'s sessions, marks the current one, never shows tokens', async () => {
      const user = await register(stack);
      const second = await http(stack, '/v1/auth/login', jsonPost({ email: user.email, password: user.password }, { 'x-veltrix-client': 'VeltriX test phone' }));
      assert.equal(second.status, 200);
      const list = await http(stack, '/v1/me/sessions', { headers: user.auth });
      assert.equal(list.status, 200);
      assert.equal(list.body.data.sessions.length, 2);
      assert.equal(list.body.data.sessions.filter((s: { current: boolean }) => s.current).length, 1);
      const text = JSON.stringify(list.body);
      assert.ok(!text.includes(user.token) && !text.includes(second.body.data.session.token) && !text.includes('token_hash'));
      assert.ok(list.body.data.sessions.some((s: { client: string }) => s.client === 'VeltriX test phone'));
      assert.equal((await http(stack, '/v1/me/sessions')).status, 401);
    });

    it('ending another device kills exactly that session, the audit trail notes it', async () => {
      const user = await register(stack);
      const other = (await http(stack, '/v1/auth/login', jsonPost({ email: user.email, password: user.password }))).body.data.session.token as string;
      const sessions = (await http(stack, '/v1/me/sessions', { headers: user.auth })).body.data.sessions as Array<{ id: string; current: boolean }>;
      const target = sessions.find((s) => !s.current);
      assert.ok(target);
      const res = await http(stack, `/v1/me/sessions/${target.id}`, { method: 'DELETE', headers: user.auth });
      assert.deepEqual(res.body.data, { revoked: true, current: false });
      assert.equal((await http(stack, '/v1/me', { headers: { authorization: `Bearer ${other}` } })).status, 401, 'the ended device is signed out');
      assert.equal((await http(stack, '/v1/me', { headers: user.auth })).status, 200, 'this device still works');
      assert.ok((await audit('auth.session_revoked')).some((e) => e.userId === user.userId));
      assert.equal((await http(stack, `/v1/me/sessions/${target.id}`, { method: 'DELETE', headers: user.auth })).status, 404, 'already gone');
    });

    it('somebody else\'s session id looks like a missing one and stays alive', async () => {
      const a = await register(stack);
      const b = await register(stack);
      const bId = ((await http(stack, '/v1/me/sessions', { headers: b.auth })).body.data.sessions as Array<{ id: string }>)[0]?.id ?? '';
      assert.equal((await http(stack, `/v1/me/sessions/${bId}`, { method: 'DELETE', headers: a.auth })).status, 404);
      assert.equal((await http(stack, '/v1/me', { headers: b.auth })).status, 200);
      assert.equal((await http(stack, '/v1/me/sessions/not-a-session', { method: 'DELETE', headers: a.auth })).status, 404);
    });

    it('ending the current session signs this device out', async () => {
      const user = await register(stack);
      const own = ((await http(stack, '/v1/me/sessions', { headers: user.auth })).body.data.sessions as Array<{ id: string }>)[0]?.id ?? '';
      const res = await http(stack, `/v1/me/sessions/${own}`, { method: 'DELETE', headers: user.auth });
      assert.deepEqual(res.body.data, { revoked: true, current: true });
      assert.equal((await http(stack, '/v1/me', { headers: user.auth })).status, 401);
    });

    it('password change over HTTP: wrong guesses lock with 429 and Retry-After', async () => {
      const user = await register(stack);
      let last = 0;
      for (let i = 0; i < 6; i += 1) {
        const res = await http(stack, '/v1/me/password', jsonPost({ currentPassword: `wrong-pass-${i}`, newPassword: 'brand-new-pass-9' }, user.auth));
        last = res.status;
        if (i < 5) assert.equal(res.status, 401);
      }
      assert.equal(last, 429);
      const right = await http(stack, '/v1/me/password', jsonPost({ currentPassword: user.password, newPassword: 'brand-new-pass-9' }, user.auth));
      assert.equal(right.status, 429, 'even the right password is refused while locked');
      assert.ok(Number(right.headers.get('retry-after')) > 0);
    });
  });

  describe('5. audit trail of trading actions', () => {
    const market = (id: string) => ({ clientOrderId: id, symbol: 'BTCUSDT', side: 'BUY', quantity: '0.001' });
    const limit = (id: string) => ({ clientOrderId: id, symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', quantity: '0.001', limitPrice: '59000' });

    it('records an order once (a replay is not a new action), a cancel and a reset', async () => {
      const user = await register(stack);
      const before = (await audit('trade.order_placed')).filter((e) => e.userId === user.userId).length;
      const first = await http(stack, '/v1/demo/orders', jsonPost(market('aud-market-001'), user.auth));
      assert.equal(first.status, 201);
      const replay = await http(stack, '/v1/demo/orders', jsonPost(market('aud-market-001'), user.auth));
      assert.equal(replay.status, 200);
      const placed = (await audit('trade.order_placed')).filter((e) => e.userId === user.userId);
      assert.equal(placed.length - before, 1, 'one entry for two identical requests');
      assert.equal(placed[0]?.details.orderId, first.body.data.order.orderId);
      assert.equal(placed[0]?.details.status, 'FILLED');
      assert.equal(placed[0]?.details.side, 'BUY');

      const resting = await http(stack, '/v1/demo/orders', jsonPost(limit('aud-limit-001'), user.auth));
      const orderId = resting.body.data.order.orderId as string;
      assert.equal((await http(stack, `/v1/demo/orders/${orderId}/cancel`, { method: 'POST', headers: user.auth })).status, 200);
      assert.ok((await audit('trade.order_cancelled')).some((e) => e.userId === user.userId && e.details.orderId === orderId));

      assert.equal((await http(stack, '/v1/demo/account/reset', { method: 'POST', headers: user.auth })).status, 200);
      assert.ok((await audit('demo.account_reset')).some((e) => e.userId === user.userId));
    });

    it('a rejected request (validation error) writes no trade entry; the trail holds no e-mail, token or address', async () => {
      const user = await register(stack);
      const count = async () => (await audit('trade.order_placed')).filter((e) => e.userId === user.userId).length;
      const before = await count();
      assert.equal((await http(stack, '/v1/demo/orders', jsonPost({ ...market('aud-bad-0001'), quantity: 'abc' }, user.auth))).status, 400);
      assert.equal(await count(), before);
      const dump = JSON.stringify(stack.app.db.all('SELECT * FROM audit_log'));
      assert.ok(!dump.includes(user.email) && !dump.includes(user.token) && !dump.includes('127.0.0.1'));
    });
  });

  describe('7. metrics and readiness', () => {
    it('/v1/ops/metrics needs an operator token (read-only is enough) and speaks Prometheus text', async () => {
      assert.equal((await fetch(`${stack.base}/v1/ops/metrics`)).status, 401);
      assert.equal((await fetch(`${stack.base}/v1/ops/metrics`, { headers: ops('x'.repeat(46)) })).status, 401);
      await http(stack, '/health');
      await http(stack, '/v1/market/quote');
      const res = await fetch(`${stack.base}/v1/ops/metrics`, { headers: ops(OPS_READ) });
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') ?? '', /^text\/plain; version=0\.0\.4/);
      const text = await res.text();
      for (const expected of [
        /veltrix_http_requests_total\{group="health",status="2xx"\} \d+/,
        /veltrix_http_requests_total\{group="market",status="2xx"\} \d+/,
        /veltrix_http_request_duration_ms_bucket\{group="health",le="\+Inf"\} \d+/,
        /veltrix_db_up 1/,
        /veltrix_db_size_bytes|veltrix_db_ping_ms [\d.]+/,
        /veltrix_market_live\{symbol="BTCUSDT"\} 1/,
        /veltrix_ws_clients \d+/,
        /process_resident_memory_bytes \d+/,
        /veltrix_suspicious_requests_total\{reason="probe_signature"\} \d+/,
      ]) assert.match(text, expected);
      assert.ok(!text.includes(OPS) && !text.includes('@'), 'no secrets or e-mail addresses in metrics');
    });

    it('scraping does not fill the audit trail', async () => {
      const count = () => stack.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'ops.access'")?.n ?? 0;
      const before = count();
      for (let i = 0; i < 5; i += 1) await fetch(`${stack.base}/v1/ops/metrics`, { headers: ops(OPS_READ) });
      assert.equal(count(), before);
    });

    it('/ready reports the database as ok', async () => {
      const ready = await http(stack, '/ready');
      assert.equal(ready.status, 200);
      assert.equal(ready.body.data.database, 'ok');
    });

    it('/ready answers 503 when the database stops answering (its own stack: the database is closed under it)', async () => {
      const fake = new FakeBybitServer({ deltaIntervalMs: 50 });
      const own = await startStack(await fake.start());
      try {
        await waitLive(own);
        assert.equal((await http(own, '/ready')).status, 200);
        own.app.db.close();
        const down = await http(own, '/ready');
        assert.equal(down.status, 503);
        assert.equal((await http(own, '/health')).status, 200, 'liveness stays up: the process is alive, it is not ready');
      } finally {
        await own.app.stop().catch(() => undefined);
        await fake.stop();
      }
    });
  });

  describe('6. suspicious traffic over HTTP', () => {
    it('a scanner that asks for .env, wp-admin and traversal paths is recorded (hashed address, no payload)', async () => {
      for (const path of ['/.env', '/wp-admin/setup.php', '/v1/market/quote?symbol=..%2f..%2fetc%2fpasswd', "/v1/support/articles?q=' OR 1=1--"]) await fetch(`${stack.base}${path}`);
      const entries = await audit('security.suspicious');
      assert.ok(entries.some((e) => e.details.reason === 'probe_signature'));
      const dump = JSON.stringify(stack.app.db.all("SELECT * FROM audit_log WHERE event = 'security.suspicious'"));
      assert.ok(!dump.includes('passwd') && !dump.includes('wp-admin') && !dump.includes('127.0.0.1'), 'the request text and the address are not stored');
      assert.ok(stack.app.securityMonitor.snapshot().probe_signature >= 4);
    });
  });
});

describe('6b. SecurityMonitor unit', () => {
  const MALICIOUS = [
    '/v1/market/quote?symbol=../../etc/passwd',
    '/v1/market/quote?symbol=%2e%2e%2f%2e%2e%2fsecret',
    '/v1/market/quote?symbol=%252e%252e%252fetc',
    '/v1/support/articles?q=<script>alert(1)</script>',
    "/v1/support/articles?q=1' union select password from users--",
    '/v1/support/articles?q=1%20UNION%20ALL%20SELECT%20null',
    '/v1/x?a=${jndi:ldap://evil/a}',
    '/.git/config',
    '/.env',
    '/phpmyadmin/index.php',
    '/v1/x?a=%00',
    "/v1/support/articles?q=x'; DROP TABLE users;--",
  ];
  const BENIGN = [
    '/v1/market/quote?symbol=BTCUSDT',
    '/v1/demo/orders?limit=50&before=1234',
    '/v1/support/articles?q=как+вывести+деньги',
    '/v1/support/articles?q=what+is+a+limit+order',
    '/v1/cg/coins/markets?vs_currency=usd&order=market_cap_desc',
    '/health',
    '/v1/support/articles?q=union+of+assets',
    '/v1/support/articles?q=select+a+plan',
  ];
  it('flags typical attack strings', () => {
    for (const target of MALICIOUS) assert.ok(hasSignature(target), `should flag ${target}`);
  });
  it('does not flag ordinary requests (including words like "union" or "select" in normal text)', () => {
    for (const target of BENIGN) assert.ok(!hasSignature(target), `should not flag ${target}`);
  });

  function monitor(clock: ManualClock) {
    const db = openDatabase(':memory:');
    const audit = new AuditLog({ db, clock, secrets: new ServerSecrets(db, 's'.repeat(40)) });
    return { db, audit, monitor: new SecurityMonitor({ config: { notFoundPerMin: 5, unauthorizedPerMin: 4, rateLimitedPerMin: 3 }, clock, logger: silentLogger, audit }) };
  }

  it('many 404s in a minute from one address is reported once per cooldown; other addresses are not blamed', () => {
    const clock = new ManualClock();
    const { monitor: m, audit } = monitor(clock);
    for (let i = 0; i < 20; i += 1) m.observe({ ip: '198.51.100.1', status: 404, method: 'GET', target: `/nope${i}` });
    m.observe({ ip: '198.51.100.2', status: 404, method: 'GET', target: '/nope' });
    assert.equal(audit.recent({ limit: 10, event: 'security.suspicious' }).length, 1);
    assert.equal(m.snapshot().many_not_found, 1);
  });

  it('the count is per minute: slow scanning under the threshold is not reported', () => {
    const clock = new ManualClock();
    const { monitor: m, audit } = monitor(clock);
    for (let i = 0; i < 20; i += 1) {
      m.observe({ ip: '198.51.100.1', status: 404, method: 'GET', target: '/nope' });
      clock.advance(20_000);
    }
    assert.equal(audit.recent({ limit: 10, event: 'security.suspicious' }).length, 0);
  });

  it('401/403 and 429 bursts are separate reasons', () => {
    const clock = new ManualClock();
    const { monitor: m } = monitor(clock);
    for (let i = 0; i < 4; i += 1) m.observe({ ip: '198.51.100.1', status: i % 2 === 0 ? 401 : 403, method: 'POST', target: '/v1/me' });
    for (let i = 0; i < 3; i += 1) m.observe({ ip: '198.51.100.1', status: 429, method: 'POST', target: '/v1/auth/login' });
    assert.equal(m.snapshot().many_unauthorized, 1);
    assert.equal(m.snapshot().many_rate_limited, 1);
  });

  it('one audit entry per address and reason within the cooldown, another after it; memory is bounded', () => {
    const clock = new ManualClock();
    const { monitor: m, audit } = monitor(clock);
    for (let i = 0; i < 10; i += 1) m.observe({ ip: '198.51.100.1', status: 200, method: 'GET', target: '/.env' });
    assert.equal(audit.recent({ limit: 50, event: 'security.suspicious' }).length, 1);
    assert.equal(m.snapshot().probe_signature, 10, 'every detection is counted');
    clock.advance(11 * MINUTE);
    m.observe({ ip: '198.51.100.1', status: 200, method: 'GET', target: '/.env' });
    assert.equal(audit.recent({ limit: 50, event: 'security.suspicious' }).length, 2);
    for (let i = 0; i < 25_000; i += 1) m.observe({ ip: `10.${i % 250}.${Math.floor(i / 250)}.1`, status: 200, method: 'GET', target: '/health' });
    assert.ok(m.trackedAddresses() <= 20_000);
  });
});

describe('7b. Metrics unit', () => {
  it('groups routes into a bounded set of labels (a client can not create series)', () => {
    assert.equal(routeGroup('/health'), 'health');
    assert.equal(routeGroup('/v1/market/quote'), 'market');
    assert.equal(routeGroup('/v1/demo/orders/demo_ord_x/cancel'), 'demo');
    assert.equal(routeGroup('/v1/ops/metrics'), 'ops');
    assert.equal(routeGroup('/anything/else/' + 'x'.repeat(500)), 'other');
  });

  it('histogram buckets are cumulative and quantiles come from them', () => {
    const m = new Metrics();
    for (const ms of [1, 3, 8, 20, 40, 90, 200, 400, 900, 4_000]) m.record('market', 200, ms, 1_000);
    m.record('market', 503, 6_000, 1_000);
    const text = m.render([]);
    assert.match(text, /le="5"\} 2\n/);
    assert.match(text, /le="1000"\} 9\n/);
    assert.match(text, /le="\+Inf"\} 11\n/);
    assert.match(text, /veltrix_http_requests_total\{group="market",status="5xx"\} 1/);
    assert.equal(m.quantile('market', 0.5), 100, 'the 6th of 11 samples (90 ms) lies in the bucket whose upper bound is 100');
    assert.equal(m.totalServerErrors(), 1);
    assert.equal(m.recentServerErrors(1_500, 1_000), 1);
    assert.equal(m.recentServerErrors(5_000, 1_000), 0);
  });

  it('label values are escaped', () => {
    const text = new Metrics().render([{ name: 'x_gauge', help: 'h', type: 'gauge', value: 1, labels: { a: 'q"uote\\ and\nnewline' } }]);
    assert.ok(text.includes('x_gauge{a="q\\"uote\\\\ and\\nnewline"} 1'));
  });
});

describe('8. incident notices', () => {
  const URL_ = 'https://hooks.example.com/services/T000/B000/secretsecret';
  function notifier(fetchImpl: (url: string, init: RequestInit) => Promise<Response>, clock = new ManualClock(), url: string | null = URL_) {
    const config = loadConfig({ NODE_ENV: 'test', INCIDENT_WEBHOOK_URL: URL_ });
    const http_ = new OutboundHttp({ rules: outboundRules(config), timeoutMs: 1_000, maxBytes: 1_000, fetchImpl });
    return new IncidentNotifier({ http: http_, url: url ?? undefined, cooldownMs: 30 * MINUTE, clock, logger: silentLogger });
  }

  it('POSTs {text, kind, severity, at} to the webhook, and the allow-list contains only that exact origin and path', async () => {
    const calls: Array<{ url: string; body: any }> = [];
    const n = notifier(async (url, init) => {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return new Response('ok', { status: 200 });
    });
    assert.equal(await n.notify({ kind: 'database', severity: 'critical', message: 'The database does not answer.' }), true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, URL_);
    assert.match(calls[0]?.body.text, /CRITICAL.*database[\s\S]*does not answer/);
    assert.equal(calls[0]?.body.kind, 'database');
    const rules = outboundRules(loadConfig({ NODE_ENV: 'test', INCIDENT_WEBHOOK_URL: URL_ }));
    const outbound = new OutboundHttp({ rules, timeoutMs: 1_000, maxBytes: 1_000 });
    assert.ok(outbound.isAllowed('POST', URL_));
    assert.ok(!outbound.isAllowed('GET', URL_), 'only POST');
    assert.ok(!outbound.isAllowed('POST', 'https://hooks.example.com/other'), 'only that path');
    assert.ok(!outbound.isAllowed('POST', 'https://evil.example.com/services/T000/B000/secretsecret'), 'only that host');
  });

  it('the same kind is not repeated within the cooldown, but a recovery notice always goes out', async () => {
    const clock = new ManualClock();
    let sent = 0;
    const n = notifier(async () => {
      sent += 1;
      return new Response('ok');
    }, clock);
    await n.notify({ kind: 'market-data', severity: 'critical', message: 'down' });
    await n.notify({ kind: 'market-data', severity: 'critical', message: 'still down' });
    await n.notify({ kind: 'market-data', severity: 'info', message: 'live again' });
    assert.equal(sent, 2);
    assert.equal(n.stats.suppressed, 1);
    clock.advance(31 * MINUTE);
    await n.notify({ kind: 'market-data', severity: 'critical', message: 'down again' });
    assert.equal(sent, 3);
  });

  it('a failing or erroring webhook never throws and is counted; its URL (a secret) is not logged', async () => {
    const lines: string[] = [];
    const { createLogger } = await import('../src/common/logger.ts');
    const logger = createLogger({ level: 'debug', sink: (line) => lines.push(line) });
    const config = loadConfig({ NODE_ENV: 'test', INCIDENT_WEBHOOK_URL: URL_ });
    const make = (fetchImpl: (url: string, init: RequestInit) => Promise<Response>) => new IncidentNotifier({ http: new OutboundHttp({ rules: outboundRules(config), timeoutMs: 1_000, maxBytes: 1_000, fetchImpl }), url: URL_, cooldownMs: 0, clock: new ManualClock(), logger });
    const down = make(async () => {
      throw new TypeError('fetch failed');
    });
    assert.equal(await down.notify({ kind: 'a', severity: 'critical', message: 'x' }), false);
    const refused = make(async () => new Response('no', { status: 500 }));
    assert.equal(await refused.notify({ kind: 'b', severity: 'critical', message: 'x' }), false);
    assert.equal(down.stats.failed, 1);
    assert.equal(refused.stats.failed, 1);
    assert.ok(!lines.join('\n').includes('secretsecret'));
  });

  it('without a webhook the notice is only logged', async () => {
    let calls = 0;
    const n = notifier(async () => {
      calls += 1;
      return new Response('ok');
    }, new ManualClock(), null);
    assert.equal(await n.notify({ kind: 'x', severity: 'warning', message: 'y' }), false);
    assert.equal(calls, 0);
  });
});

describe('8b. HealthWatcher: what the app reports on its own', () => {
  function rig() {
    const clock = new ManualClock();
    const sent: string[] = [];
    let dbDown = false;
    let markets: Array<{ symbol: string; status: string }> = [{ symbol: 'BTCUSDT', status: 'live' }];
    let errors = 0;
    const watcher = new HealthWatcher({
      clock,
      logger: silentLogger,
      incidents: {
        notify: async (n) => {
          sent.push(`${n.kind}:${n.severity}`);
          return true;
        },
      },
      dbPing: () => {
        if (dbDown) throw new Error('disk I/O error');
      },
      marketStatuses: () => markets,
      serverErrorsLastMinute: () => errors,
      marketDownAfterMs: 120_000,
      errorBurstPerMin: 20,
    });
    return { clock, sent, watcher, set: { db: (v: boolean) => (dbDown = v), markets: (m: typeof markets) => (markets = m), errors: (n: number) => (errors = n) } };
  }

  it('a healthy system says nothing', () => {
    const { watcher, clock, sent } = rig();
    for (let i = 0; i < 20; i += 1) {
      watcher.tick();
      clock.advance(15_000);
    }
    assert.deepEqual(sent, []);
  });

  it('market data down for less than the threshold is silent, longer is critical (once), recovery is announced', () => {
    const { watcher, clock, sent, set } = rig();
    set.markets([{ symbol: 'BTCUSDT', status: 'reconnecting' }]);
    for (let i = 0; i < 6; i += 1) {
      watcher.tick();
      clock.advance(15_000);
    } // 90 s
    assert.deepEqual(sent, []);
    for (let i = 0; i < 6; i += 1) {
      watcher.tick();
      clock.advance(15_000);
    } // 180 s
    assert.deepEqual(sent, ['market-data:critical'], 'reported exactly once');
    set.markets([{ symbol: 'BTCUSDT', status: 'live' }]);
    watcher.tick();
    assert.deepEqual(sent, ['market-data:critical', 'market-data:info']);
    watcher.tick();
    assert.equal(sent.length, 2, 'the recovery is announced once');
  });

  it('a short blip that recovers before the threshold is never reported', () => {
    const { watcher, clock, sent, set } = rig();
    set.markets([{ symbol: 'BTCUSDT', status: 'stale' }]);
    watcher.tick();
    clock.advance(45_000);
    set.markets([{ symbol: 'BTCUSDT', status: 'live' }]);
    watcher.tick();
    clock.advance(200_000);
    watcher.tick();
    assert.deepEqual(sent, []);
  });

  it('a database that does not answer is critical, and its return is announced', () => {
    const { watcher, sent, set } = rig();
    set.db(true);
    watcher.tick();
    set.db(false);
    watcher.tick();
    assert.deepEqual(sent, ['database:critical', 'database:info']);
  });

  it('a burst of server errors is critical', () => {
    const { watcher, sent, set } = rig();
    set.errors(19);
    watcher.tick();
    assert.deepEqual(sent, []);
    set.errors(20);
    watcher.tick();
    assert.deepEqual(sent, ['error-burst:critical']);
  });

  it('a closed LIVE release gate records one audit event and sends one sanitized notice', async () => {
    const bybit = new FakeBybitServer({ deltaIntervalMs: 50 });
    const notices: Array<{ kind: string; severity: string; text: string }> = [];
    const stack = await startStack(await bybit.start(), {
      LIVE_TRADING_ENABLED: 'true',
      INCIDENT_WEBHOOK_URL: 'https://hooks.example.invalid/services/fixture',
    }, silentLogger, {
      fetchImpl: async (url, init) => {
        if (url.startsWith('https://hooks.example.invalid/')) {
          notices.push(JSON.parse(String(init.body)));
          return new Response('ok');
        }
        return new Response('{}', { status: 404 });
      },
    });
    try {
      await waitFor(() => notices.some(({ kind }) => kind === 'live-release-gate'), 2_000, 'LIVE gate incident');
      await stack.app.live.tick();
      await stack.app.live.tick();
      const gateNotices = notices.filter(({ kind }) => kind === 'live-release-gate');
      assert.equal(gateNotices.length, 1);
      assert.equal(gateNotices[0]?.severity, 'warning');
      assert.match(gateNotices[0]?.text ?? '', /GATES_FILE_MISSING/);
      assert.doesNotMatch(gateNotices[0]?.text ?? '', /example|services|fixture/);
      assert.equal(stack.app.audit.count('live.release_gate_changed', 60_000), 1);
    } finally {
      await stack.app.stop();
      await bybit.stop();
    }
  });

  it('wired into the real app: a failing scheduled backup tells the operator through the webhook', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vx-inc-'));
    writeFileSync(join(dir, 'a-file'), 'x'); // a directory cannot be created below a file: the backup must fail
    const bybit = new FakeBybitServer({ deltaIntervalMs: 50 });
    const posts: Array<{ kind: string; severity: string }> = [];
    // Real time for everything (feed, sockets) except the hour-long timers, which the test fires by hand:
    // moving a manual clock by an hour would make the app reconnect to the fake exchange thousands of times.
    const longTimers: Array<() => void> = [];
    const clock: Clock = {
      ...systemClock,
      setInterval: (fn, ms) => (ms >= HOUR ? (longTimers.push(fn), longTimers.length) : systemClock.setInterval(fn, ms)),
      clearInterval: (handle) => (typeof handle === 'number' ? undefined : systemClock.clearInterval(handle)),
    };
    const stack = await startStack(
      await bybit.start(),
      { DATABASE_PATH: join(dir, 'v.db'), BACKUP_INTERVAL_HOURS: '1', BACKUP_DIR: join(dir, 'a-file', 'backups'), INCIDENT_WEBHOOK_URL: 'https://hooks.example.com/services/abc' },
      silentLogger,
      {
        clock,
        fetchImpl: async (url, init) => {
          if (url.startsWith('https://hooks.example.com/')) {
            posts.push(JSON.parse(String(init.body)));
            return new Response('ok');
          }
          return new Response('{}', { status: 404 });
        },
      },
    );
    try {
      assert.ok(longTimers.length > 0, 'the backup timer is registered');
      for (const fire of longTimers) fire();
      await waitFor(() => posts.length > 0, 5_000, 'incident webhook call');
      assert.deepEqual(posts[0] && { kind: posts[0].kind, severity: posts[0].severity }, { kind: 'backup', severity: 'critical' });
    } finally {
      await stack.app.stop();
      await bybit.stop();
    }
  });
});

describe('9. configuration of the new settings', () => {
  const base = { NODE_ENV: 'test' };
  it('defaults: legacy proxy mode, no webhook, documented thresholds', () => {
    const c = loadConfig(base);
    assert.equal(c.trustProxyHops, 0);
    assert.equal(c.incidents?.webhookUrl, undefined);
    assert.equal(c.incidents?.cooldownMs, 30 * MINUTE);
    assert.equal(c.incidents?.marketDownAfterMs, 120_000);
    assert.equal(c.securityMonitor?.notFoundPerMin, 30);
  });
  it('TRUST_PROXY_HOPS needs TRUST_PROXY=true and stays within 0..10', () => {
    assert.throws(() => loadConfig({ ...base, TRUST_PROXY_HOPS: '1' }), (e: unknown) => e instanceof ConfigError && /TRUST_PROXY_HOPS needs TRUST_PROXY=true/.test(e.message));
    assert.equal(loadConfig({ ...base, TRUST_PROXY: 'true', TRUST_PROXY_HOPS: '2' }).trustProxyHops, 2);
    assert.throws(() => loadConfig({ ...base, TRUST_PROXY: 'true', TRUST_PROXY_HOPS: '11' }), ConfigError);
  });
  it('INCIDENT_WEBHOOK_URL must be https without credentials, and is never shown in the safe summary', async () => {
    for (const bad of ['http://hooks.example.com/x', 'not a url', 'https://user:pw@hooks.example.com/x']) {
      assert.throws(() => loadConfig({ ...base, INCIDENT_WEBHOOK_URL: bad }), (e: unknown) => e instanceof ConfigError && /INCIDENT_WEBHOOK_URL/.test(e.message) && !e.message.includes('pw@'));
    }
    const { toSafeSummary } = await import('../src/config/config.ts');
    const summary = JSON.stringify(toSafeSummary(loadConfig({ ...base, INCIDENT_WEBHOOK_URL: 'https://hooks.example.com/services/TOPSECRET' })));
    assert.ok(!summary.includes('TOPSECRET') && summary.includes('"incidentWebhookConfigured":true'));
  });
});

describe('10. SQL: parameters everywhere, a reviewed list of dynamic statements', () => {
  /** Every place where SQL text is assembled with ${…}. Each is reviewed: the interpolated part is a constant, never input. */
  const REVIEWED: ReadonlyArray<{ file: string; fragment: string; why: string }> = [
    { file: 'ops/backup.ts', fragment: 'FROM ${table}', why: 'table name from a fixed list in the same function' },
    { file: 'demo-trading/demo-ledger.ts', fragment: 'DELETE FROM ${table}', why: 'table name from a constant array' },
    { file: 'demo-trading/demo-ledger.ts', fragment: "${symbol === null ? '' : 'AND symbol = ?'}", why: 'chooses between two constant fragments; the value is a bound parameter' },
    { file: 'demo-trading/demo-ledger.ts', fragment: 'FROM ${table} WHERE user_id = ? AND seq < ? ${symbolFilter}', why: 'table is a typed union of three names; filter is a constant' },
    { file: 'db/database.ts', fragment: 'SAVEPOINT ${name}', why: 'name is sp_<counter>' },
    { file: 'db/database.ts', fragment: 'RELEASE ${name}', why: 'name is sp_<counter>' },
    { file: 'db/database.ts', fragment: 'ROLLBACK TO ${name}', why: 'name is sp_<counter>' },
    { file: 'accounts/accounts-service.ts', fragment: 'SELECT ${USER_COLUMNS} FROM users', why: 'USER_COLUMNS is a module constant' },
    { file: 'security/audit-log.ts', fragment: "${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}", why: 'where holds constant "col = ?" strings; values are bound' },
  ];

  function sourceFiles(dir: string, prefix = ''): string[] {
    return readdirSync(dir).flatMap((name) => {
      const full = join(dir, name);
      return statSync(full).isDirectory() ? sourceFiles(full, `${prefix}${name}/`) : name.endsWith('.ts') ? [`${prefix}${name}`] : [];
    });
  }

  it('no source file builds SQL with ${…} outside the reviewed list', () => {
    const root = new URL('../src/', import.meta.url).pathname;
    const offenders: string[] = [];
    for (const file of sourceFiles(root)) {
      if (file.startsWith('dev/')) continue; // development imitations, never run in production
      const lines = readFileSync(join(root, file), 'utf8').split('\n');
      lines.forEach((line, index) => {
        if (!/(SELECT|INSERT INTO|UPDATE|DELETE FROM|SAVEPOINT|RELEASE|ROLLBACK TO|PRAGMA)\b/.test(line) || !line.includes('${')) return;
        if (/^\s*(\/\/|\*)/.test(line) || /logger\.|AppError|throw new|message|hint/.test(line)) return;
        if (!REVIEWED.some((entry) => entry.file === file && line.includes(entry.fragment))) offenders.push(`${file}:${index + 1}: ${line.trim().slice(0, 120)}`);
      });
    }
    assert.deepEqual(offenders, []);
  });

  it('SQL injection through the API: hostile values are data, not SQL', async () => {
    const bybit = new FakeBybitServer({ deltaIntervalMs: 100 });
    const stack = await startStack(await bybit.start());
    try {
      await waitLive(stack);
      const user = await register(stack);
      const evil = ["' OR '1'='1", "'; DROP TABLE users;--", '" OR ""="', '1; DELETE FROM sessions'];
      for (const value of evil) {
        const login = await http(stack, '/v1/auth/login', jsonPost({ email: value, password: value }));
        assert.ok([400, 401].includes(login.status), `login with ${value}: ${login.status}`);
        assert.equal((await http(stack, `/v1/support/articles?q=${encodeURIComponent(value)}`)).status, 200);
        assert.ok([400, 404].includes((await http(stack, `/v1/demo/orders/${encodeURIComponent(value)}`, { headers: user.auth })).status));
        assert.ok([400, 404].includes((await http(stack, `/v1/market/quote?symbol=${encodeURIComponent(value)}`)).status));
        assert.equal((await http(stack, '/v1/me', jsonPatch({ displayName: value }, user.auth))).status, 200, 'stored as plain text');
      }
      assert.equal((await http(stack, '/v1/me', { headers: user.auth })).status, 200, 'the session table is intact');
      assert.equal(stack.app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM users')?.n, 1, 'the users table is intact');
      assert.equal((await http(stack, '/v1/me', { headers: user.auth })).body.data.user.displayName, '1; DELETE FROM sessions'.slice(0, 40));
    } finally {
      await stack.app.stop();
      await bybit.stop();
    }
  });
});

function jsonPatch(body: unknown, headers: Record<string, string>): RequestInit {
  return { method: 'PATCH', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) };
}
