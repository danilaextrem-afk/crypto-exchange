/**
 * Phase 10 — security hardening. Real code, real SQLite; clocks are manual where time matters.
 *
 *  1. Login lockout: one address can not lock somebody else's account (it failed on the Phase 3 code),
 *     a distributed guesser is still stopped, the lock expires, a good login resets the counter.
 *  2. Session age: a sliding session that is used regularly still ends at the hard limit.
 *  3. Server secret: kept out of the database when SERVER_SECRET is set.
 *  4. Configuration validation of the new settings.
 *  5. Operator roles (full / read-only) and Strict-Transport-Security over real HTTP.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { AccountsService } from '../src/accounts/accounts-service.ts';
import { ManualClock } from '../src/common/clock.ts';
import { AppError } from '../src/common/errors.ts';
import { silentLogger } from '../src/common/logger.ts';
import { ConfigError } from '../src/common/errors.ts';
import { loadConfig } from '../src/config/config.ts';
import type { AuthConfig } from '../src/config/config.ts';
import { openDatabase } from '../src/db/database.ts';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import { ServerSecrets } from '../src/security/server-secrets.ts';
import { http, jsonPost, register, startStack } from './e2e-support.ts';
import type { Stack } from './e2e-support.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const PASSWORD = 'test-pass-1';

function authConfig(overrides: Partial<AuthConfig> = {}): AuthConfig {
  return { scryptCost: 10, sessionTtlMs: 10 * HOUR, webCookieSecure: true, rateLimit: { capacity: 10, perMinute: 10 }, maxLoginFailures: 5, lockoutMs: 60_000, registrationsPerIpPerDay: 20, ...overrides };
}

function accountsWith(clock: ManualClock, config: AuthConfig) {
  const db = openDatabase(':memory:');
  return { db, accounts: new AccountsService({ db, config, clock, logger: silentLogger }) };
}

async function failsWith429(promise: Promise<unknown>): Promise<AppError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof AppError, 'an AppError is expected');
    assert.equal(error.httpStatus, 429);
    assert.equal(error.code, 'RATE_LIMITED');
    return error;
  }
  assert.fail('expected the login to be refused with 429');
}

async function failsWith401(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof AppError);
    assert.equal(error.httpStatus, 401);
    return;
  }
  assert.fail('expected the login to be refused with 401');
}

describe('Login lockout (two tiers)', () => {
  async function accountsWithUser(config: AuthConfig, clock = new ManualClock()) {
    const { accounts, db } = accountsWith(clock, config);
    await accounts.register({ email: 'victim@example.com', password: PASSWORD, displayName: undefined }, 'test');
    return { accounts, db, clock };
  }

  it('an attacker locks out only their own address, not the account owner', async () => {
    const { accounts } = await accountsWithUser(authConfig());
    for (let i = 0; i < 5; i += 1) await failsWith401(accounts.login({ email: 'victim@example.com', password: `wrong-pass-${i}` }, 'test', '203.0.113.7'));
    // The attacker's address is now locked, even with the right password...
    await failsWith429(accounts.login({ email: 'victim@example.com', password: PASSWORD }, 'test', '203.0.113.7'));
    // ...but the real owner, from their own address, is not.
    const result = await accounts.login({ email: 'victim@example.com', password: PASSWORD }, 'test', '198.51.100.9');
    assert.equal(result.user.email, 'victim@example.com');
  });

  it('a distributed attack (many addresses, one e-mail) is stopped by the per-e-mail tier', async () => {
    const { accounts } = await accountsWithUser(authConfig({ maxLoginFailuresPerEmail: 6 }));
    for (let i = 0; i < 6; i += 1) await failsWith401(accounts.login({ email: 'victim@example.com', password: `wrong-pass-${i}` }, 'test', `192.0.2.${i + 1}`));
    // Every address has failed once, none is locked on its own, but the e-mail as a whole is.
    const error = await failsWith429(accounts.login({ email: 'victim@example.com', password: PASSWORD }, 'test', '192.0.2.200'));
    assert.ok(Number(error.details?.retryAfterMs) > 0, 'the answer says when to retry');
  });

  it('the lock ends after LOGIN_LOCKOUT_MS', async () => {
    const { accounts, clock } = await accountsWithUser(authConfig());
    for (let i = 0; i < 5; i += 1) await failsWith401(accounts.login({ email: 'victim@example.com', password: `wrong-pass-${i}` }, 'test', '203.0.113.7'));
    await failsWith429(accounts.login({ email: 'victim@example.com', password: PASSWORD }, 'test', '203.0.113.7'));
    clock.advance(61_000);
    const result = await accounts.login({ email: 'victim@example.com', password: PASSWORD }, 'test', '203.0.113.7');
    assert.ok(result.session.token.startsWith('vxs_'));
  });

  it('a correct login clears the counter of that address', async () => {
    const { accounts } = await accountsWithUser(authConfig());
    for (let round = 0; round < 3; round += 1) {
      for (let i = 0; i < 4; i += 1) await failsWith401(accounts.login({ email: 'victim@example.com', password: `wrong-pass-${i}` }, 'test', '203.0.113.7'));
      await accounts.login({ email: 'victim@example.com', password: PASSWORD }, 'test', '203.0.113.7');
    }
  });

  it('unknown e-mails are counted per address as well (no way to tell them from real ones)', async () => {
    const { accounts } = await accountsWithUser(authConfig());
    for (let i = 0; i < 5; i += 1) await failsWith401(accounts.login({ email: 'nobody@example.com', password: `wrong-pass-${i}` }, 'test', '203.0.113.7'));
    await failsWith429(accounts.login({ email: 'nobody@example.com', password: PASSWORD }, 'test', '203.0.113.7'));
  });

  it('keeps working without an address (internal callers, older tests): they share one counter', async () => {
    const { accounts } = await accountsWithUser(authConfig());
    for (let i = 0; i < 5; i += 1) await failsWith401(accounts.login({ email: 'victim@example.com', password: `wrong-pass-${i}` }, 'test'));
    await failsWith429(accounts.login({ email: 'victim@example.com', password: PASSWORD }, 'test'));
  });
});

describe('Session hard age limit', () => {
  it('a session used every few hours still ends at SESSION_MAX_AGE_DAYS and never lives past it', async () => {
    const clock = new ManualClock();
    const { accounts, db } = accountsWith(clock, authConfig({ sessionMaxAgeMs: 25 * HOUR }));
    const { session } = await accounts.register({ email: 'aged@example.com', password: PASSWORD, displayName: undefined }, 'test');
    const created = Number(db.get<{ created_at: number }>('SELECT created_at FROM sessions')?.created_at);
    for (let hour = 9; hour <= 18; hour += 9) {
      clock.advance(9 * HOUR);
      assert.ok(accounts.authenticate(session.token), `still valid after ${hour} h of regular use`);
    }
    clock.advance(6 * HOUR); // 24 h in total
    assert.ok(accounts.authenticate(session.token), 'valid at 24 h');
    const expiresAt = Number(db.get<{ expires_at: number }>('SELECT expires_at FROM sessions')?.expires_at);
    assert.ok(expiresAt <= created + 25 * HOUR, 'the sliding expiry is capped at the hard limit');
    clock.advance(2 * HOUR); // 26 h in total: past the hard limit although it was used 2 h ago
    assert.equal(accounts.authenticate(session.token), null, 'the hard limit ends a regularly used session');
    assert.equal(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM sessions')?.n, 0, 'the row is removed');
  });

  it('defaults to 90 days when the configuration gives no limit', async () => {
    const clock = new ManualClock();
    const { accounts } = accountsWith(clock, authConfig());
    const { session } = await accounts.register({ email: 'default@example.com', password: PASSWORD, displayName: undefined }, 'test');
    // The session is used every 9 hours (inside the 10 h idle TTL), so only the hard limit can end it.
    let endedAfterMs: number | null = null;
    for (let elapsed = 9 * HOUR; elapsed <= 100 * DAY; elapsed += 9 * HOUR) {
      clock.advance(9 * HOUR);
      if (accounts.authenticate(session.token) === null) {
        endedAfterMs = elapsed;
        break;
      }
    }
    assert.ok(endedAfterMs !== null, 'a session that is used all the time must still end');
    assert.ok(endedAfterMs >= 89.5 * DAY && endedAfterMs <= 90.5 * DAY, `it ended after ${(endedAfterMs / DAY).toFixed(2)} days, expected about 90`);
  });

  it('logging in again after the limit gives a fresh session', async () => {
    const clock = new ManualClock();
    const { accounts } = accountsWith(clock, authConfig({ sessionMaxAgeMs: 25 * HOUR }));
    const first = await accounts.register({ email: 'again@example.com', password: PASSWORD, displayName: undefined }, 'test');
    clock.advance(26 * HOUR);
    assert.equal(accounts.authenticate(first.session.token), null);
    const second = await accounts.login({ email: 'again@example.com', password: PASSWORD }, 'test', '203.0.113.1');
    assert.ok(accounts.authenticate(second.session.token));
  });
});

describe('Server secret', () => {
  const SECRET = 'a-long-random-server-secret-for-tests-0123456789';

  it('without SERVER_SECRET the key is kept in the database (documented trade-off)', () => {
    const db = openDatabase(':memory:');
    const secrets = new ServerSecrets(db);
    assert.equal(secrets.external, false);
    assert.equal(db.all('SELECT * FROM server_meta WHERE key = ?', 'hmac_key').length, 1);
    assert.equal(new ServerSecrets(db).ipHash('203.0.113.7'), secrets.ipHash('203.0.113.7'), 'the same database gives the same hashes');
  });

  it('with SERVER_SECRET no key is stored in the database', () => {
    const db = openDatabase(':memory:');
    const secrets = new ServerSecrets(db, SECRET);
    assert.equal(secrets.external, true);
    assert.equal(db.all('SELECT * FROM server_meta').length, 0, 'server_meta holds nothing');
    const everything = JSON.stringify(db.all("SELECT name FROM sqlite_master WHERE type = 'table'").flatMap((t) => db.all(`SELECT * FROM ${String((t as { name: string }).name)}`)));
    assert.ok(!everything.includes(SECRET), 'the secret is not in any table');
  });

  it('hashes are the same for the same secret on any database, and differ for another secret', () => {
    const a = new ServerSecrets(openDatabase(':memory:'), SECRET);
    const b = new ServerSecrets(openDatabase(':memory:'), SECRET);
    const c = new ServerSecrets(openDatabase(':memory:'), `${SECRET}-other`);
    assert.equal(a.ipHash('203.0.113.7'), b.ipHash('203.0.113.7'));
    assert.notEqual(a.ipHash('203.0.113.7'), c.ipHash('203.0.113.7'));
    assert.notEqual(a.ipHash('203.0.113.7'), new ServerSecrets(openDatabase(':memory:')).ipHash('203.0.113.7'), 'and differs from a database-held key');
  });

  it('setting SERVER_SECRET removes a key left in the database by an earlier run', () => {
    const db = openDatabase(':memory:');
    new ServerSecrets(db);
    assert.equal(db.all('SELECT * FROM server_meta WHERE key = ?', 'hmac_key').length, 1);
    new ServerSecrets(db, SECRET);
    assert.equal(db.all('SELECT * FROM server_meta WHERE key = ?', 'hmac_key').length, 0, 'a copy of the database no longer holds a key');
  });

  it('an empty SERVER_SECRET counts as not set', () => {
    const db = openDatabase(':memory:');
    assert.equal(new ServerSecrets(db, '').external, false);
  });
});

describe('Configuration of the Phase 10 settings', () => {
  const base = { NODE_ENV: 'test', DATABASE_PATH: ':memory:' };

  it('defaults: 90-day hard limit, per-e-mail tier ten times the per-address tier, HSTS off outside production', () => {
    const config = loadConfig(base);
    assert.equal(config.auth.sessionMaxAgeMs, 90 * DAY);
    assert.equal(config.auth.maxLoginFailuresPerEmail, 50);
    assert.equal(config.api.hstsMaxAgeSeconds, 0);
    assert.equal(config.auth.serverSecret, undefined);
    assert.equal(config.ops.readOnlyToken, undefined);
  });

  it('HSTS is on by default in production (180 days) and can be switched off', () => {
    const production = { NODE_ENV: 'production', DATABASE_PATH: '/tmp/vx-test.db', EMAIL_VERIFICATION: 'off' };
    assert.equal(loadConfig(production).api.hstsMaxAgeSeconds, 15_552_000);
    assert.equal(loadConfig({ ...production, HSTS_MAX_AGE_SECONDS: '0' }).api.hstsMaxAgeSeconds, 0);
  });

  it('the per-e-mail tier follows LOGIN_MAX_FAILURES unless set explicitly', () => {
    assert.equal(loadConfig({ ...base, LOGIN_MAX_FAILURES: '3' }).auth.maxLoginFailuresPerEmail, 30);
    assert.equal(loadConfig({ ...base, LOGIN_MAX_FAILURES: '3', LOGIN_MAX_FAILURES_PER_EMAIL: '7' }).auth.maxLoginFailuresPerEmail, 7);
  });

  it('rejects a hard limit shorter than the sliding TTL', () => {
    assert.throws(() => loadConfig({ ...base, SESSION_TTL_DAYS: '30', SESSION_MAX_AGE_DAYS: '10' }), (error: unknown) => error instanceof ConfigError && /SESSION_MAX_AGE_DAYS/.test(error.message));
  });

  it('rejects a short or spaced SERVER_SECRET without echoing it', () => {
    for (const bad of ['too-short-secret', `${'x'.repeat(20)} ${'y'.repeat(20)}`]) {
      assert.throws(
        () => loadConfig({ ...base, SERVER_SECRET: bad }),
        (error: unknown) => error instanceof ConfigError && /SERVER_SECRET/.test(error.message) && !error.message.includes(bad),
      );
    }
    assert.equal(loadConfig({ ...base, SERVER_SECRET: 'x'.repeat(40) }).auth.serverSecret, 'x'.repeat(40));
  });

  it('rejects an OPS_READONLY_TOKEN equal to OPS_TOKEN or of bad shape, and never shows it in the safe summary', async () => {
    const token = 'r'.repeat(40);
    assert.throws(() => loadConfig({ ...base, OPS_TOKEN: token, OPS_READONLY_TOKEN: token }), (error: unknown) => error instanceof ConfigError && /must differ/.test(error.message));
    assert.throws(() => loadConfig({ ...base, OPS_READONLY_TOKEN: 'short' }), (error: unknown) => error instanceof ConfigError && /OPS_READONLY_TOKEN/.test(error.message));
    const { toSafeSummary } = await import('../src/config/config.ts');
    const summary = JSON.stringify(toSafeSummary(loadConfig({ ...base, OPS_TOKEN: 'o'.repeat(40), OPS_READONLY_TOKEN: token, SERVER_SECRET: 's'.repeat(40) })));
    for (const secret of [token, 'o'.repeat(40), 's'.repeat(40)]) assert.ok(!summary.includes(secret));
    assert.ok(summary.includes('"opsReadOnlyEndpoint":true') && summary.includes('"serverSecretConfigured":true'));
  });
});

describe('Operator roles and HSTS over HTTP', () => {
  const FULL = 'full-ops-token-for-tests-only-0123456789abcdef';
  const READ = 'read-ops-token-for-tests-only-0123456789abcdef';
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

  async function stackWith(env: Record<string, string>): Promise<Stack> {
    const stack = await startStack(feedUrl, env);
    stacks.push(stack);
    return stack;
  }
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

  it('the read-only token reads, the full token reads and writes', async () => {
    const stack = await stackWith({ OPS_TOKEN: FULL, OPS_READONLY_TOKEN: READ });
    assert.equal((await http(stack, '/v1/ops/audit', { headers: bearer(READ) })).status, 200);
    assert.equal((await http(stack, '/v1/ops/audit', { headers: bearer(FULL) })).status, 200);
    assert.equal((await http(stack, '/v1/ops/ai', { headers: bearer(READ) })).status, 200);
  });

  it('the read-only token can not use a route that spends money (403), and the attempt is audited', async () => {
    const stack = await stackWith({ OPS_TOKEN: FULL, OPS_READONLY_TOKEN: READ });
    const refused = await http(stack, '/v1/ops/ai/probe', jsonPost({}, bearer(READ)));
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error.code, 'UNAUTHORIZED');
    assert.match(refused.body.error.message, /read-only/);
    const denied = stack.app.audit.recent({ limit: 10, event: 'ops.denied' });
    assert.ok(denied.some((entry) => entry.details.reason === 'read_only_token'));
    const withFull = await http(stack, '/v1/ops/ai/probe', jsonPost({}, bearer(FULL)));
    assert.ok(![401, 403, 404].includes(withFull.status), `the full token is let through (got ${withFull.status})`);
  });

  it('unknown tokens get 401, and a user session is not an operator token', async () => {
    const stack = await stackWith({ OPS_TOKEN: FULL, OPS_READONLY_TOKEN: READ });
    assert.equal((await http(stack, '/v1/ops/audit', { headers: bearer('x'.repeat(46)) })).status, 401);
    const user = await register(stack);
    assert.equal((await http(stack, '/v1/ops/audit', { headers: user.auth })).status, 401);
    assert.equal((await http(stack, '/v1/ops/audit')).status, 401);
  });

  it('with only a read-only token configured, write routes do not exist (404) and reading works', async () => {
    const stack = await stackWith({ OPS_READONLY_TOKEN: READ });
    assert.equal((await http(stack, '/v1/ops/audit', { headers: bearer(READ) })).status, 200);
    assert.equal((await http(stack, '/v1/ops/ai/probe', jsonPost({}, bearer(READ)))).status, 404);
  });

  it('with no operator token at all, nothing exists under /v1/ops (404)', async () => {
    const stack = await stackWith({});
    assert.equal((await http(stack, '/v1/ops/audit', { headers: bearer(READ) })).status, 404);
  });

  it('the audit trail records which role was used', async () => {
    const stack = await stackWith({ OPS_TOKEN: FULL, OPS_READONLY_TOKEN: READ });
    await http(stack, '/v1/ops/audit', { headers: bearer(READ) });
    await http(stack, '/v1/ops/audit', { headers: bearer(FULL) });
    const roles = stack.app.audit.recent({ limit: 10, event: 'ops.access' }).map((entry) => entry.details.role);
    assert.ok(roles.includes('read') && roles.includes('full'));
  });

  it('HSTS: sent on API answers (success and error) only when HSTS_MAX_AGE_SECONDS > 0', async () => {
    const off = await stackWith({});
    assert.equal((await http(off, '/health')).headers.get('strict-transport-security'), null);
    const on = await stackWith({ HSTS_MAX_AGE_SECONDS: '3600' });
    assert.equal((await http(on, '/health')).headers.get('strict-transport-security'), 'max-age=3600');
    assert.equal((await http(on, '/v1/no-such-route')).headers.get('strict-transport-security'), 'max-age=3600', 'also on errors');
  });

  it('HSTS: sent with the website files too', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vx-site-'));
    writeFileSync(join(dir, 'index.html'), '<!doctype html><title>VeltriX</title>');
    const on = await stackWith({ WEB_DIST_DIR: dir, HSTS_MAX_AGE_SECONDS: '3600' });
    const page = await fetch(`${on.base}/`);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('strict-transport-security'), 'max-age=3600');
    const off = await stackWith({ WEB_DIST_DIR: dir });
    assert.equal((await fetch(`${off.base}/`)).headers.get('strict-transport-security'), null);
  });
});
