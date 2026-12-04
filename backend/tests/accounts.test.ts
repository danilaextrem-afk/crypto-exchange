import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { AccountsService, hashToken } from '../src/accounts/accounts-service.ts';
import { ManualClock } from '../src/common/clock.ts';
import { AppError } from '../src/common/errors.ts';
import { silentLogger } from '../src/common/logger.ts';
import { hashPassword, needsRehash, passwordProblem, verifyPassword } from '../src/common/passwords.ts';
import { openDatabase } from '../src/db/database.ts';
import { http, json, jsonPost, register, startStack } from './e2e-support.ts';
import type { Stack } from './e2e-support.ts';

const NO_FEED = 'ws://127.0.0.1:9/v5/public/spot';
let stack: Stack;

before(async () => {
  stack = await startStack(NO_FEED, { LOGIN_MAX_FAILURES: '3' });
});

after(async () => {
  await stack.app.stop();
});

describe('Passwords', () => {
  it('hashes with scrypt and a random salt, verifies in constant time, never stores the password', async () => {
    const a = await hashPassword('correct horse 1', 10);
    const b = await hashPassword('correct horse 1', 10);
    assert.match(a, /^scrypt\$10\$8\$1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{86}$/);
    assert.notEqual(a, b, 'random salt');
    assert.ok(!a.includes('correct'));
    assert.equal(await verifyPassword('correct horse 1', a), true);
    assert.equal(await verifyPassword('correct horse 2', a), false);
    assert.equal(await verifyPassword('x', 'garbage'), false, 'malformed hashes never match');
    assert.equal(needsRehash(a, 10), false);
    assert.equal(needsRehash(a, 15), true, 'cost upgrades are detected');
  });

  it('enforces length and a letter + digit, and refuses the e-mail as password', () => {
    assert.ok(passwordProblem('short1', 'a@b.cc'));
    assert.ok(passwordProblem('onlyletters', 'a@b.cc'));
    assert.ok(passwordProblem('1234567890', 'a@b.cc'));
    assert.ok(passwordProblem('me1@example.com', 'me1@example.com'));
    assert.equal(passwordProblem('пароль-2026', 'a@b.cc'), null, 'any script counts as letters');
  });
});

describe('Accounts over HTTP', () => {
  it('registers, normalizes the e-mail and refuses duplicates and weak input', async () => {
    const res = await http(stack, '/v1/auth/register', jsonPost({ email: '  New.User@Example.COM ', password: 'test-pass-1' }));
    assert.equal(res.status, 201);
    assert.equal(res.body.data.user.email, 'new.user@example.com');
    assert.equal(res.body.data.user.displayName, 'new.user', 'default name from the e-mail');
    assert.match(res.body.data.session.token, /^vxs_[A-Za-z0-9_-]{43}$/);
    assert.ok(!JSON.stringify(res.body).includes('scrypt'), 'no hash in responses');
    const dup = await http(stack, '/v1/auth/register', jsonPost({ email: 'NEW.user@example.com', password: 'other-pass-2' }));
    assert.equal(dup.status, 409);
    assert.equal(dup.body.error.code, 'EMAIL_TAKEN');
    assert.equal((await http(stack, '/v1/auth/register', jsonPost({ email: 'not-an-email', password: 'test-pass-1' }))).status, 400);
    const weak = await http(stack, '/v1/auth/register', jsonPost({ email: 'weak@example.com', password: 'qwertyuiop' }));
    assert.equal(weak.body.error.code, 'WEAK_PASSWORD');
    const extra = await http(stack, '/v1/auth/register', jsonPost({ email: 'x@example.com', password: 'test-pass-1', role: 'admin' }));
    assert.equal(extra.status, 400, 'unknown fields are refused');
    assert.ok(!JSON.stringify(weak.body).includes('qwertyuiop'), 'submitted values are never echoed');
  });

  it('logs in with the same answer for unknown e-mails and wrong passwords, then locks the e-mail', async () => {
    const user = await register(stack);
    const unknown = await http(stack, '/v1/auth/login', jsonPost({ email: 'nobody@example.com', password: 'test-pass-1' }));
    const wrong = await http(stack, '/v1/auth/login', jsonPost({ email: user.email, password: 'wrong-pass-9' }));
    assert.equal(unknown.status, 401);
    assert.equal(wrong.status, 401);
    assert.deepEqual(unknown.body.error, wrong.body.error, 'no account enumeration through login');
    assert.equal(wrong.body.error.code, 'INVALID_CREDENTIALS');
    const ok = await http(stack, '/v1/auth/login', jsonPost({ email: user.email.toUpperCase(), password: user.password }));
    assert.equal(ok.status, 200);
    assert.notEqual(ok.body.data.session.token, user.token, 'a new session per login');
    for (let i = 0; i < 3; i++) await http(stack, '/v1/auth/login', jsonPost({ email: user.email, password: 'wrong-pass-9' }));
    const locked = await http(stack, '/v1/auth/login', jsonPost({ email: user.email, password: user.password }));
    assert.equal(locked.status, 429, 'even the right password waits out the lockout');
    assert.ok(Number(locked.headers.get('retry-after')) > 0);
  });

  it('requires a valid session and revokes it on logout', async () => {
    const user = await register(stack);
    assert.equal((await http(stack, '/v1/me')).status, 401);
    const me = await http(stack, '/v1/me', { headers: user.auth });
    assert.equal(me.body.data.user.email, user.email);
    assert.deepEqual(me.body.data.settings, { hideBalances: false, confirmOrders: true, notifyOrderFills: true, deviceNotifications: true, notifyMarketMoves: false });
    const lower = await http(stack, '/v1/me', { headers: { authorization: `bearer ${user.token}` } });
    assert.equal(lower.status, 200, 'the scheme is case-insensitive');
    const forged = await http(stack, '/v1/me', { headers: { authorization: `Bearer ${user.token.slice(0, -1)}${user.token.endsWith('A') ? 'B' : 'A'}` } });
    assert.equal(forged.status, 401);
    assert.equal(forged.headers.get('www-authenticate'), 'Bearer');
    assert.equal((await http(stack, '/v1/auth/logout', { method: 'POST', headers: user.auth })).status, 200);
    assert.equal((await http(stack, '/v1/me', { headers: user.auth })).status, 401);
  });

  it('logs out everywhere', async () => {
    const user = await register(stack);
    const second = (await http(stack, '/v1/auth/login', jsonPost({ email: user.email, password: user.password }))).body.data.session.token;
    const res = await http(stack, '/v1/auth/logout-all', { method: 'POST', headers: user.auth });
    assert.equal(res.body.data.revokedSessions, 2);
    assert.equal((await http(stack, '/v1/me', { headers: { authorization: `Bearer ${second}` } })).status, 401);
  });

  it('updates profile and settings with strict validation', async () => {
    const user = await register(stack);
    const profile = await http(stack, '/v1/me', json('PATCH', { displayName: '  Анна  ' }, user.auth));
    assert.equal(profile.body.data.user.displayName, 'Анна');
    const settings = await http(stack, '/v1/me/settings', json('PATCH', { hideBalances: true, notifyOrderFills: false }, user.auth));
    assert.equal(settings.body.data.settings.hideBalances, true);
    assert.equal(settings.body.data.settings.confirmOrders, true, 'untouched settings keep their value');
    assert.equal((await http(stack, '/v1/me/settings', json('PATCH', { hideBalances: 'yes' }, user.auth))).status, 400);
    assert.equal((await http(stack, '/v1/me/settings', json('PATCH', { theme: 'light' }, user.auth))).status, 400);
    assert.equal((await http(stack, '/v1/me/settings', json('PATCH', {}, user.auth))).status, 400);
    assert.equal((await http(stack, '/v1/me', { headers: user.auth })).body.data.settings.notifyOrderFills, false, 'persisted');
  });

  it('changing the password keeps this session, ends the others and leaves a security notification', async () => {
    const user = await register(stack);
    const other = (await http(stack, '/v1/auth/login', jsonPost({ email: user.email, password: user.password }))).body.data.session.token;
    const bad = await http(stack, '/v1/me/password', jsonPost({ currentPassword: 'wrong-pass-1', newPassword: 'brand-new-2' }, user.auth));
    assert.equal(bad.body.error.code, 'INVALID_CREDENTIALS');
    const ok = await http(stack, '/v1/me/password', jsonPost({ currentPassword: user.password, newPassword: 'brand-new-2' }, user.auth));
    assert.equal(ok.status, 200);
    assert.equal((await http(stack, '/v1/me', { headers: user.auth })).status, 200);
    assert.equal((await http(stack, '/v1/me', { headers: { authorization: `Bearer ${other}` } })).status, 401);
    assert.equal((await http(stack, '/v1/auth/login', jsonPost({ email: user.email, password: user.password }))).status, 401);
    assert.equal((await http(stack, '/v1/auth/login', jsonPost({ email: user.email, password: 'brand-new-2' }))).status, 200);
    const items = (await http(stack, '/v1/notifications', { headers: user.auth })).body.data.items as Array<{ kind: string; title: string }>;
    // Newest first: the password change, two «new sign-in» notices (final release), the welcome message.
    assert.deepEqual(items.map((n) => n.kind), ['security', 'security', 'security', 'system']);
    assert.equal(items.filter((n) => n.title === 'Новый вход в аккаунт').length, 2);
    assert.equal(items.filter((n) => n.title === 'Пароль изменён').length, 1);
  });

  it('deletes the account with every row that belongs to it', async () => {
    const user = await register(stack);
    await http(stack, '/v1/alerts', jsonPost({ coinId: 'bitcoin', symbol: 'btc', name: 'Bitcoin', condition: 'above', targetPrice: '100000' }, user.auth));
    assert.equal((await http(stack, '/v1/me/delete', jsonPost({ password: 'wrong-pass-1' }, user.auth))).status, 401);
    assert.equal((await http(stack, '/v1/me/delete', jsonPost({ password: user.password }, user.auth))).status, 200);
    assert.equal((await http(stack, '/v1/me', { headers: user.auth })).status, 401);
    const { db } = stack.app;
    for (const table of ['users', 'sessions', 'user_settings', 'demo_accounts', 'demo_balances', 'demo_ledger', 'notifications', 'price_alerts']) {
      const column = table === 'users' ? 'id' : 'user_id';
      const left = db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`, user.userId)?.n;
      assert.equal(Number(left), 0, table);
    }
    assert.equal((await http(stack, '/v1/auth/login', jsonPost({ email: user.email, password: user.password }))).status, 401);
  });

  it('stores only hashes: no clear-text password or session token in the database', async () => {
    const user = await register(stack, { password: 'very-unique-pass-77' });
    const dump = JSON.stringify([...stack.app.db.all('SELECT * FROM users'), ...stack.app.db.all('SELECT * FROM sessions')]);
    assert.ok(!dump.includes('very-unique-pass-77'));
    assert.ok(!dump.includes(user.token));
    assert.ok(dump.includes(hashToken(user.token)), 'the SHA-256 of the token is what is stored');
  });
});

describe('Sessions (unit, manual clock)', () => {
  function service(clock: ManualClock) {
    const db = openDatabase(':memory:');
    return new AccountsService({ db, config: { scryptCost: 10, sessionTtlMs: 10 * 3_600_000, webCookieSecure: true, rateLimit: { capacity: 10, perMinute: 10 }, maxLoginFailures: 5, lockoutMs: 60_000, registrationsPerIpPerDay: 20 }, clock, logger: silentLogger });
  }

  it('expire after the TTL unless used, and slide forward when used', async () => {
    const clock = new ManualClock();
    const accounts = service(clock);
    const { session } = await accounts.register({ email: 'ttl@example.com', password: 'test-pass-1', displayName: undefined }, 'test');
    clock.advance(9 * 3_600_000);
    assert.ok(accounts.authenticate(session.token), 'still valid after 9 h');
    clock.advance(9 * 3_600_000);
    assert.ok(accounts.authenticate(session.token), 'use at 9 h extended it');
    clock.advance(11 * 3_600_000);
    assert.equal(accounts.authenticate(session.token), null, 'idle longer than the TTL: expired');
  });

  it('rejects malformed tokens without touching the database', async () => {
    const accounts = service(new ManualClock());
    assert.equal(accounts.authenticate(''), null);
    assert.equal(accounts.authenticate("vxs_' OR 1=1 --"), null);
  });

  it('surfaces the duplicate-e-mail race as EMAIL_TAKEN', async () => {
    const accounts = service(new ManualClock());
    const results = await Promise.allSettled([
      accounts.register({ email: 'race@example.com', password: 'test-pass-1', displayName: undefined }, 't'),
      accounts.register({ email: 'race@example.com', password: 'test-pass-1', displayName: undefined }, 't'),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    const failure = results.find((r) => r.status === 'rejected');
    assert.ok(failure !== undefined && failure.reason instanceof AppError && failure.reason.code === 'EMAIL_TAKEN');
  });
});
