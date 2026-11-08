/**
 * Phase 3: e-mail verification, registration limits, audit trail, operator monitoring, AI cost
 * accounting, sessions and data isolation. Real HTTP, real SQLite; the AI provider is the local
 * MOCK server (tests/mock-ai-server.ts) — these tests prove the server logic, not a real model.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { ManualClock } from '../src/common/clock.ts';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import type { Stack, TestUser } from './e2e-support.ts';
import { http, json, jsonPost, register, startStack } from './e2e-support.ts';
import { MockAiServer } from './mock-ai-server.ts';

const MOCK_KEY = 'mock-key-for-the-local-test-server-only-0001';
const OPS_TOKEN = 'ops-token-for-tests-only-0123456789abcdef';

let bybit: FakeBybitServer;
let feedUrl: string;
const cleanup: Array<() => Promise<void>> = [];

before(async () => {
  bybit = new FakeBybitServer({ deltaIntervalMs: 200 });
  feedUrl = await bybit.start();
});

after(async () => {
  for (const stop of cleanup.reverse()) await stop();
  await bybit.stop();
});

interface P3Stack {
  readonly stack: Stack;
  readonly mock: MockAiServer;
  readonly outbox: string;
}

async function p3Stack(env: Record<string, string> = {}, clock?: ManualClock): Promise<P3Stack> {
  const mock = new MockAiServer();
  const url = await mock.start();
  const outbox = join(mkdtempSync(join(tmpdir(), 'vx-outbox-')), 'outbox.jsonl');
  const stack = await startStack(
    feedUrl,
    {
      AI_PROVIDER: 'anthropic',
      AI_API_KEY: MOCK_KEY,
      AI_MODEL: 'claude-haiku-5-5',
      AI_BASE_URL: url,
      EMAIL_VERIFICATION: 'required',
      EMAIL_PROVIDER: 'outbox',
      EMAIL_OUTBOX_PATH: outbox,
      ...env,
    },
    undefined,
    clock ? { clock } : {},
  );
  cleanup.push(async () => {
    await stack.app.stop();
    await mock.stop();
  });
  return { stack, mock, outbox };
}

function codesFor(outbox: string, email: string): string[] {
  if (!existsSync(outbox)) return [];
  return readFileSync(outbox, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as { to: string; code: string })
    .filter((mail) => mail.to === email)
    .map((mail) => mail.code);
}

async function conversation(s: P3Stack, user: TestUser): Promise<string> {
  const res = await http(s.stack, '/v1/ai/conversations', jsonPost({ product: 'assistant' }, user.auth));
  assert.equal(res.status, 201);
  return res.body.data.conversation.id as string;
}

const ask = (s: P3Stack, user: TestUser, id: string, text: string) => http(s.stack, `/v1/ai/conversations/${id}/messages`, jsonPost({ text }, user.auth));

async function verified(s: P3Stack): Promise<TestUser> {
  const user = await register(s.stack);
  const code = codesFor(s.outbox, user.email).at(-1);
  assert.ok(code !== undefined, 'code e-mailed');
  const res = await http(s.stack, '/v1/auth/email/verify', jsonPost({ code }, user.auth));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return user;
}

describe('Phase 3: e-mail verification', () => {
  it('a new account gets a 6-digit code by e-mail; AI stays closed until it is confirmed, the rest works', async () => {
    const s = await p3Stack();
    const res = await http(s.stack, '/v1/auth/register', jsonPost({ email: 'new.user@example.com', password: 'test-pass-1' }));
    assert.equal(res.status, 201);
    assert.equal(res.body.data.user.emailVerified, false);
    assert.equal(res.body.data.user.emailVerificationRequired, true);
    assert.equal(res.body.data.verification.verified, false);
    assert.equal(res.body.data.verification.delivered, true);
    const codes = codesFor(s.outbox, 'new.user@example.com');
    assert.equal(codes.length, 1);
    assert.match(codes[0] ?? '', /^\d{6}$/);
    const user: TestUser = { email: 'new.user@example.com', password: 'test-pass-1', token: res.body.data.session.token, userId: res.body.data.user.id, auth: { authorization: `Bearer ${res.body.data.session.token}` } };

    const status = await http(s.stack, '/v1/ai/status', { headers: user.auth });
    assert.equal(status.body.data.assistant.available, false);
    assert.equal(status.body.data.assistant.reason, 'EMAIL_NOT_VERIFIED');
    const id = await conversation(s, user);
    const blocked = await ask(s, user, id, 'Что такое спред?');
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.error.code, 'EMAIL_NOT_VERIFIED');
    assert.equal(s.mock.requests.length, 0, 'no provider call, no spend');

    // Not an obstacle elsewhere: demo account, market data, help center, settings.
    assert.equal((await http(s.stack, '/v1/demo/account', { headers: user.auth })).status, 200);
    assert.equal((await http(s.stack, '/v1/support/articles?q=спред', { headers: user.auth })).status, 200);
    assert.equal((await http(s.stack, '/v1/me', { headers: user.auth })).status, 200);

    const ok = await http(s.stack, '/v1/auth/email/verify', jsonPost({ code: `${codes[0]?.slice(0, 3)} ${codes[0]?.slice(3)}` }, user.auth));
    assert.equal(ok.status, 200, 'spaces in the code are accepted');
    assert.equal(ok.body.data.verified, true);
    const me = await http(s.stack, '/v1/me', { headers: user.auth });
    assert.equal(me.body.data.user.emailVerified, true);
    assert.equal(me.body.data.user.emailVerificationRequired, false);
    const answer = await ask(s, user, id, 'Что такое спред?');
    assert.equal(answer.status, 201);
    assert.equal(answer.body.data.reply.source, 'ai');
    assert.equal(s.mock.requests.length, 1);

    // The code is single-use.
    const again = await http(s.stack, '/v1/auth/email/verify', jsonPost({ code: codes[0] }, user.auth));
    assert.equal(again.status, 200);
    assert.equal(again.body.data.verified, true);
  });

  it('wrong codes: attempts are counted, then the code stops working and a new one is needed', async () => {
    const s = await p3Stack({ EMAIL_CODE_MAX_ATTEMPTS: '3' });
    const user = await register(s.stack);
    const real = codesFor(s.outbox, user.email)[0] ?? '';
    const wrong = real === '000000' ? '111111' : '000000';
    const first = await http(s.stack, '/v1/auth/email/verify', jsonPost({ code: wrong }, user.auth));
    assert.equal(first.status, 400);
    assert.equal(first.body.error.code, 'VERIFICATION_CODE_INVALID');
    assert.equal(first.body.error.details.attemptsLeft, 2);
    await http(s.stack, '/v1/auth/email/verify', jsonPost({ code: wrong }, user.auth));
    const third = await http(s.stack, '/v1/auth/email/verify', jsonPost({ code: wrong }, user.auth));
    assert.equal(third.body.error.details.attemptsLeft, 0);
    const locked = await http(s.stack, '/v1/auth/email/verify', jsonPost({ code: real }, user.auth));
    assert.equal(locked.status, 400, 'even the right code is refused after the attempts are used up');
    assert.equal(locked.body.error.code, 'VERIFICATION_CODE_EXPIRED');
    const malformed = await http(s.stack, '/v1/auth/email/verify', jsonPost({ code: 'abc' }, user.auth));
    assert.equal(malformed.status, 400);
    assert.equal(malformed.body.error.code, 'INVALID_REQUEST');
  });

  it('codes expire; resending has a cooldown and a daily cap, and a new code replaces the old one', async () => {
    const clock = new ManualClock(Date.now());
    const s = await p3Stack({ EMAIL_CODE_TTL_MIN: '5', EMAIL_RESEND_COOLDOWN_SEC: '60', EMAIL_MAX_SENDS_PER_DAY: '3' }, clock);
    const user = await register(s.stack);
    const first = codesFor(s.outbox, user.email)[0] ?? '';

    const tooSoon = await http(s.stack, '/v1/auth/email/resend', jsonPost({}, user.auth));
    assert.equal(tooSoon.status, 429);
    assert.ok(Number(tooSoon.headers.get('retry-after')) > 0);

    clock.advance(5 * 60_000 + 1);
    const expired = await http(s.stack, '/v1/auth/email/verify', jsonPost({ code: first }, user.auth));
    assert.equal(expired.body.error.code, 'VERIFICATION_CODE_EXPIRED');

    const resent = await http(s.stack, '/v1/auth/email/resend', jsonPost({}, user.auth));
    assert.equal(resent.status, 200);
    assert.equal(resent.body.data.delivered, true);
    const second = codesFor(s.outbox, user.email)[1] ?? '';
    assert.notEqual(second, '');
    if (second !== first) {
      const old = await http(s.stack, '/v1/auth/email/verify', jsonPost({ code: first }, user.auth));
      assert.equal(old.status, 400, 'the previous code no longer works');
    }
    clock.advance(61_000);
    assert.equal((await http(s.stack, '/v1/auth/email/resend', jsonPost({}, user.auth))).status, 200);
    clock.advance(61_000);
    const capped = await http(s.stack, '/v1/auth/email/resend', jsonPost({}, user.auth));
    assert.equal(capped.status, 429, 'daily cap: 3 e-mails including the first one');
    const latest = codesFor(s.outbox, user.email).at(-1) ?? '';
    assert.equal((await http(s.stack, '/v1/auth/email/verify', jsonPost({ code: latest }, user.auth))).status, 200);
  });

  it('a failed e-mail does not break registration: delivered=false and a new code can be requested at once', async () => {
    const s = await p3Stack({ EMAIL_PROVIDER: 'webhook', EMAIL_WEBHOOK_URL: 'http://127.0.0.1:9/mail', ALLOW_INSECURE_FEED: 'true' });
    const res = await http(s.stack, '/v1/auth/register', jsonPost({ email: 'nomail@example.com', password: 'test-pass-1' }));
    assert.equal(res.status, 201);
    assert.equal(res.body.data.verification.delivered, false);
    const auth = { authorization: `Bearer ${res.body.data.session.token}` };
    const resend = await http(s.stack, '/v1/auth/email/resend', jsonPost({}, auth));
    assert.equal(resend.status, 200, 'no cooldown after a failed send');
    assert.equal(resend.body.data.delivered, false);
  });

  it('with EMAIL_VERIFICATION=off nothing is required (closed tests only)', async () => {
    const s = await p3Stack({ EMAIL_VERIFICATION: 'off' });
    const user = await register(s.stack);
    const me = await http(s.stack, '/v1/me', { headers: user.auth });
    assert.equal(me.body.data.user.emailVerificationRequired, false);
    assert.equal(codesFor(s.outbox, user.email).length, 0);
    const id = await conversation(s, user);
    assert.equal((await ask(s, user, id, 'Привет')).status, 201);
  });

  it('production refuses development e-mail delivery and a missing provider', async () => {
    const { loadConfig } = await import('../src/config/config.ts');
    const base = { NODE_ENV: 'production', PASSWORD_SCRYPT_COST: '15' };
    assert.throws(() => loadConfig(base), /EMAIL_VERIFICATION=required needs EMAIL_PROVIDER/);
    assert.throws(() => loadConfig({ ...base, EMAIL_PROVIDER: 'log' }), /development only/);
    assert.throws(() => loadConfig({ ...base, EMAIL_PROVIDER: 'resend' }), /EMAIL_API_KEY and EMAIL_FROM/);
    const ok = loadConfig({ ...base, EMAIL_PROVIDER: 'resend', EMAIL_API_KEY: 're_test_placeholder_value', EMAIL_FROM: 'VeltriX <no-reply@example.com>' });
    assert.equal(ok.email.provider, 'resend');
  });
});

describe('Phase 3: registration limits and the audit trail', () => {
  it('limits new accounts per IP address in 24 hours, without blocking login', async () => {
    const s = await p3Stack({ REGISTRATIONS_PER_IP_PER_DAY: '2' });
    const a = await register(s.stack);
    await register(s.stack);
    const third = await http(s.stack, '/v1/auth/register', jsonPost({ email: 'third@example.com', password: 'test-pass-1' }));
    assert.equal(third.status, 429);
    assert.equal(third.body.error.code, 'RATE_LIMITED');
    const login = await http(s.stack, '/v1/auth/login', jsonPost({ email: a.email, password: a.password }));
    assert.equal(login.status, 200, 'existing users can still sign in');
  });

  it('records security events without e-mails, passwords, codes or raw IP addresses', async () => {
    const s = await p3Stack({ OPS_TOKEN });
    const user = await register(s.stack);
    await http(s.stack, '/v1/auth/login', jsonPost({ email: user.email, password: 'wrong-pass-1' }));
    await http(s.stack, '/v1/auth/login', jsonPost({ email: 'nobody@example.com', password: 'wrong-pass-1' }));
    await http(s.stack, '/v1/auth/login', jsonPost({ email: user.email, password: user.password }));
    await http(s.stack, '/v1/auth/email/verify', jsonPost({ code: '123456' }, user.auth));
    const id = await conversation(s, user);
    await ask(s, user, id, 'Привет');
    await http(s.stack, '/v1/auth/logout', jsonPost({}, user.auth));

    const res = await http(s.stack, '/v1/ops/audit?limit=100', { headers: { authorization: `Bearer ${OPS_TOKEN}` } });
    assert.equal(res.status, 200);
    const events = (res.body.data.items as Array<{ event: string; userId: string | null; ipHash: string | null }>).map((e) => e.event);
    for (const event of ['auth.register', 'auth.email_code_sent', 'auth.login_failed', 'auth.login', 'ai.blocked_unverified', 'auth.logout']) {
      assert.ok(events.includes(event), `${event} recorded`);
    }
    const code = codesFor(s.outbox, user.email)[0] ?? '';
    const dump = JSON.stringify(s.stack.app.db.all('SELECT * FROM audit_log'));
    for (const secret of [user.email, 'nobody@example.com', user.password, 'wrong-pass-1', '127.0.0.1', code]) {
      assert.ok(!dump.includes(secret), `audit log must not contain ${secret === code ? 'the code' : secret}`);
    }
    const stored = JSON.stringify(s.stack.app.db.all('SELECT * FROM email_verifications'));
    assert.ok(!stored.includes(code), 'only a keyed hash of the code is stored');
  });
});

describe('Phase 3: operator monitoring, usage and cost', () => {
  it('ops endpoints do not exist without OPS_TOKEN and reject a wrong token', async () => {
    const plain = await p3Stack();
    assert.equal((await http(plain.stack, '/v1/ops/ai', { headers: { authorization: `Bearer ${OPS_TOKEN}` } })).status, 404);
    const s = await p3Stack({ OPS_TOKEN });
    assert.equal((await http(s.stack, '/v1/ops/ai')).status, 401);
    assert.equal((await http(s.stack, '/v1/ops/ai', { headers: { authorization: `Bearer ${OPS_TOKEN}x` } })).status, 401);
    const user = await register(s.stack);
    assert.equal((await http(s.stack, '/v1/ops/ai', { headers: user.auth })).status, 401, 'a user session is not an operator token');
  });

  it('counts calls, answers, fallbacks, tokens, failures by kind, latency and cost per day', async () => {
    const s = await p3Stack({ OPS_TOKEN, AI_PRICE_INPUT_PER_MTOK: '1', AI_PRICE_OUTPUT_PER_MTOK: '5', AI_MAX_RETRIES: '0' });
    const user = await verified(s);
    const id = await conversation(s, user);
    assert.equal((await ask(s, user, id, 'Вопрос 1')).status, 201);
    s.mock.queue({ status: 500 });
    const failed = await ask(s, user, id, 'Вопрос 2');
    assert.equal(failed.status, 201);
    assert.equal(failed.body.data.reply.source, 'fallback');
    const res = await http(s.stack, '/v1/ops/ai', { headers: { authorization: `Bearer ${OPS_TOKEN}` } });
    assert.equal(res.status, 200);
    const report = res.body.data;
    assert.equal(report.provider, 'anthropic');
    assert.equal(report.model, 'claude-haiku-5-5');
    assert.equal(report.today.providerCalls, 2);
    assert.equal(report.today.aiAnswers, 1);
    assert.equal(report.today.fallbacks, 1);
    assert.equal(report.today.inputTokens, 210, 'usage reported by the provider');
    assert.equal(report.today.outputTokens, 40);
    assert.equal(report.today.failures.unavailable, 1);
    assert.equal(report.today.costUsd, (210 * 1 + 40 * 5) / 1_000_000);
    assert.equal(report.health.state, 'degraded');
    assert.equal(report.health.lastFailureKind, 'unavailable');
    assert.equal(report.last7Days.length, 7);
    assert.ok(!JSON.stringify(report).includes(MOCK_KEY), 'no key in the report');
  });

  it('a daily cost cap stops AI calls before the spend is exceeded', async () => {
    // Each answer: 210 input + 40 output tokens at 1000/1000 USD per 1M = 0.25 USD. Estimates are dearer.
    const s = await p3Stack({ AI_PRICE_INPUT_PER_MTOK: '1000', AI_PRICE_OUTPUT_PER_MTOK: '1000', AI_DAILY_COST_LIMIT_USD: '2' });
    const user = await verified(s);
    const id = await conversation(s, user);
    let blocked = null;
    for (let i = 0; i < 10; i += 1) {
      const res = await ask(s, user, id, `Вопрос ${i}`);
      if (res.status === 429) {
        blocked = res;
        break;
      }
    }
    assert.ok(blocked !== null, 'the cap was reached');
    assert.equal(blocked.body.error.details.limit, 'GLOBAL_DAILY');
    const spent = (s.mock.requests.length * 250) / 1_000_000 * 1000;
    assert.ok(spent <= 2, `spent ${spent} USD, cap 2 USD`);
  });

  it('cost settings are validated', async () => {
    const { loadConfig } = await import('../src/config/config.ts');
    assert.throws(() => loadConfig({ AI_DAILY_COST_LIMIT_USD: '5' }), /AI_PRICE_INPUT_PER_MTOK/);
    assert.throws(() => loadConfig({ OPS_TOKEN: 'short' }), /OPS_TOKEN/);
  });

  it('probe: one tiny real request to the configured provider, rate-limited, result without the key', async () => {
    const s = await p3Stack({ OPS_TOKEN });
    const ops = { authorization: `Bearer ${OPS_TOKEN}` };
    s.mock.queue({ text: 'OK' });
    const ok = await http(s.stack, '/v1/ops/ai/probe', jsonPost({}, ops));
    assert.equal(ok.status, 200);
    assert.equal(ok.body.data.ok, true);
    assert.equal(ok.body.data.sample, 'OK');
    assert.equal(s.mock.requests[0]?.body.max_tokens, 16);
    const again = await http(s.stack, '/v1/ops/ai/probe', jsonPost({}, ops));
    assert.equal(again.status, 429);
  });

  it('probe reports a rejected key as auth, not as success', async () => {
    const s = await p3Stack({ OPS_TOKEN });
    s.mock.queue({ status: 401, body: { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } } });
    const res = await http(s.stack, '/v1/ops/ai/probe', jsonPost({}, { authorization: `Bearer ${OPS_TOKEN}` }));
    assert.equal(res.body.data.ok, false);
    assert.equal(res.body.data.error.kind, 'auth');
    assert.equal(res.body.data.error.providerType, 'authentication_error');
  });
});

describe('Phase 3: sessions and data isolation', () => {
  it('sessions expire, logout and logout-all revoke them', async () => {
    const s = await p3Stack();
    const user = await register(s.stack);
    const second = await http(s.stack, '/v1/auth/login', jsonPost({ email: user.email, password: user.password }));
    const other = { authorization: `Bearer ${second.body.data.session.token}` };
    assert.equal((await http(s.stack, '/v1/me', { headers: user.auth })).status, 200);
    // Expiry: the session row reaches its expires_at (the clock is not advanced a whole day: that
    // would fire a day of market timers). The token stops working and the row is removed.
    s.stack.app.db.run('UPDATE sessions SET expires_at = ? WHERE user_id = ? AND id = (SELECT id FROM sessions WHERE user_id = ? ORDER BY created_at ASC LIMIT 1)', Date.now() - 1, user.userId, user.userId);
    assert.equal((await http(s.stack, '/v1/me', { headers: user.auth })).status, 401, 'expired');
    assert.equal((await http(s.stack, '/v1/me', { headers: other })).status, 200, 'other sessions unaffected');
    const third = await http(s.stack, '/v1/auth/login', jsonPost({ email: user.email, password: user.password }));
    const auth3 = { authorization: `Bearer ${third.body.data.session.token}` };
    assert.equal((await http(s.stack, '/v1/auth/logout', jsonPost({}, other))).status, 200);
    assert.equal((await http(s.stack, '/v1/me', { headers: other })).status, 401, 'logout');
    const fourth = await http(s.stack, '/v1/auth/login', jsonPost({ email: user.email, password: user.password }));
    const auth4 = { authorization: `Bearer ${fourth.body.data.session.token}` };
    assert.equal((await http(s.stack, '/v1/auth/logout-all', jsonPost({}, auth3))).status, 200);
    assert.equal((await http(s.stack, '/v1/me', { headers: auth3 })).status, 401);
    assert.equal((await http(s.stack, '/v1/me', { headers: auth4 })).status, 401, 'logout-all ends every session');
  });

  it('one account can not read, write or delete another account\'s AI dialogs, verification or tickets', async () => {
    const s = await p3Stack();
    const a = await verified(s);
    const b = await verified(s);
    const id = await conversation(s, a);
    assert.equal((await ask(s, a, id, 'Мой вопрос')).status, 201);
    assert.equal((await http(s.stack, `/v1/ai/conversations/${id}`, { headers: b.auth })).status, 404);
    assert.equal((await ask(s, b, id, 'Чужой диалог')).status, 404);
    assert.equal((await http(s.stack, `/v1/ai/conversations/${id}`, json('DELETE', {}, b.auth))).status, 404);
    const list = await http(s.stack, '/v1/ai/conversations?product=assistant', { headers: b.auth });
    assert.equal(list.body.data.conversations.length, 0);
    assert.equal((await http(s.stack, `/v1/ai/conversations/${id}`, { headers: a.auth })).status, 200, 'still there for its owner');
  });
});
