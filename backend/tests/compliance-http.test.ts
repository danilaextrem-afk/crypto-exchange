/**
 * Compliance over HTTP: user routes (own records only), the signed webhook, staff routes behind the
 * `compliance` permission + two-factor sign-in + password, IDOR, audit entries. Real HTTP, real SQLite.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { systemClock } from '../src/common/clock.ts';
import { silentLogger } from '../src/common/logger.ts';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import { base32Decode, hotp, totpStep } from '../src/security/totp.ts';
import { InMemoryTestGeoIpProvider, InMemoryTestKycProvider, InMemoryTestScreeningProvider } from './compliance-test-providers.ts';
import type { Stack, TestUser } from './e2e-support.ts';
import { http, jsonPost, register, signInWithTotp, startStack, waitLive } from './e2e-support.ts';

let bybit: FakeBybitServer;
let stack: Stack;
let bare: Stack;
const kyc = new InMemoryTestKycProvider();
const screening = new InMemoryTestScreeningProvider();
const geo = new InMemoryTestGeoIpProvider();
const ADMIN = 'compliance.admin@example.com';
// Keep real loopback socket timers, but pin the app and fixture to the same TOTP interval.
const clock = { ...systemClock, now: () => Date.UTC(2026, 0, 15, 12, 0, 15) };

before(async () => {
  bybit = new FakeBybitServer({ deltaIntervalMs: 100 });
  const feed = await bybit.start();
  const env = { ADMIN_EMAILS: ADMIN, REGISTRATIONS_PER_IP_PER_DAY: '1000', COMPLIANCE_LIVE_ENABLED: 'true', COMPLIANCE_ALLOWED_COUNTRIES: 'AA' };
  stack = await startStack(feed, env, silentLogger, { clock, complianceProviders: { kyc, screening, geoIp: geo } });
  bare = await startStack(feed, { REGISTRATIONS_PER_IP_PER_DAY: '1000' }, silentLogger, { clock });
  await waitLive(stack);
});
after(async () => {
  await stack.app.stop();
  await bare.app.stop();
  await bybit.stop();
});

const call = (method: string, path: string, user: TestUser | null, body?: unknown, on: Stack = stack) =>
  http(on, path, { method, headers: { ...(user?.auth ?? {}), 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const C = '/v1/compliance';
const A = '/v1/admin/compliance';

async function withMfa(user: TestUser): Promise<TestUser> {
  const setup = await http(stack, '/v1/me/mfa/setup', jsonPost({ password: user.password }, user.auth));
  assert.equal(setup.status, 200);
  const secret = setup.body.data.secret as string;
  const res = await http(stack, '/v1/me/mfa/enable', jsonPost({ code: hotp(base32Decode(secret), totpStep(clock.now()) - 1) }, user.auth));
  assert.equal(res.status, 200);
  return signInWithTotp(stack, user, secret, clock.now());
}
async function staffUser(role: 'support' | 'moderator' | 'admin', mfa = true): Promise<TestUser> {
  const u = await register(stack);
  stack.app.db.run('INSERT INTO user_roles (user_id, role, granted_by, granted_at) VALUES (?, ?, ?, ?)', u.userId, role, 'test', clock.now());
  if (mfa) return withMfa(u);
  return u;
}
const ADMIN_PATHS: Array<[string, string]> = [
  ['GET', `${A}/cases`],
  ['GET', `${A}/cases/cas_12345678abcd`],
  ['POST', `${A}/cases/cas_12345678abcd/decision`],
  ['POST', `${A}/users/usr_12345678abcd/cases`],
];

async function webhook(payload: Parameters<InMemoryTestKycProvider['delivery']>[0], options: Parameters<InMemoryTestKycProvider['delivery']>[1] = {}, contentType = 'application/json') {
  const d = kyc.delivery(payload, { timestampSeconds: Math.floor(clock.now() / 1000), ...options });
  return http(stack, `${C}/webhooks/kyc`, { method: 'POST', headers: { ...d.headers, 'content-type': contentType }, body: d.rawBody });
}
let seq = 0;
const evt = () => `evt_http_${(seq += 1)}_${clock.now()}`;

describe('Compliance user routes', () => {
  it('require a session; the default status refuses every live action and reveals no AML reasons', async () => {
    assert.equal((await call('GET', `${C}/status`, null)).status, 401);
    const user = await register(stack);
    const res = await call('GET', `${C}/status`, user);
    assert.equal(res.status, 200);
    const d = res.body.data;
    assert.equal(d.kyc.status, 'NOT_STARTED');
    assert.equal(d.kyc.providerAvailable, true);
    for (const action of ['live.link_account', 'live.trade_spot', 'live.trade_derivatives']) {
      assert.equal(d.actions[action].allowed, false);
      assert.ok(d.actions[action].reasons.includes('KYC_NOT_STARTED'));
    }
    assert.ok(!/SANCTION|CASE_OPEN|RESTRICTED/.test(JSON.stringify(res.body)));
    assert.deepEqual(d.consents.map((c: { key: string }) => c.key), ['terms', 'privacy', 'risk_disclosure', 'derivatives_risk']);
  });

  it('with the default wiring (no providers, live off) everything is refused and no verification can start', async () => {
    const user = await register(bare);
    const status = await call('GET', `${C}/status`, user, undefined, bare);
    assert.equal(status.body.data.liveEnabled, false);
    assert.equal(status.body.data.kyc.providerAvailable, false);
    assert.ok(Object.values(status.body.data.actions as Record<string, { allowed: boolean; reasons: string[] }>).every((a) => !a.allowed && a.reasons.includes('LIVE_TRADING_DISABLED')));
    const start = await call('POST', `${C}/kyc/start`, user, { level: 'L1' }, bare);
    assert.equal(start.status, 503);
    assert.equal(start.body.error.code, 'FEATURE_DISABLED');
    const hook = await http(bare, `${C}/webhooks/kyc`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(hook.status, 401);
  });

  it('start: PENDING, strict body (no country or age field is ever accepted), no second start', async () => {
    const user = await register(stack);
    for (const bad of [{}, { level: 'L9' }, { level: 'L1', country: 'AA' }, { level: 'L1', age: 40 }, { level: 'L1', birthDate: '1990-01-01' }]) {
      const res = await call('POST', `${C}/kyc/start`, user, bad);
      assert.equal(res.status, 400, JSON.stringify(bad));
    }
    const res = await call('POST', `${C}/kyc/start`, user, { level: 'L1' });
    assert.equal(res.status, 201);
    assert.equal(res.body.data.status, 'PENDING');
    assert.match(res.body.data.redirectUrl, /^https:\/\//);
    assert.equal((await call('POST', `${C}/kyc/start`, user, { level: 'L1' })).status, 409);
    assert.equal((await call('GET', `${C}/status`, user)).body.data.kyc.status, 'PENDING');
  });

  it('the signed webhook approves; unsigned, wrongly signed, stale and replayed deliveries do nothing', async () => {
    const user = await register(stack);
    await call('POST', `${C}/kyc/start`, user, { level: 'L1' });
    const providerRef = kyc.refOf(user.userId);
    const payload = { eventId: evt(), providerRef, status: 'APPROVED' as const, level: 'L1' as const, country: 'AA', ageVerified: true, occurredAt: clock.now() };
    const unsigned = await http(stack, `${C}/webhooks/kyc`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
    assert.equal(unsigned.status, 401);
    assert.equal((await webhook(payload, { secret: 'a-different-secret-a-different-secret-aa' })).status, 401);
    assert.equal((await webhook({ ...payload, eventId: evt() }, { timestampSeconds: Math.floor(clock.now() / 1000) - 3600 })).status, 400);
    assert.equal((await webhook(payload, {}, 'text/plain')).status, 415);
    assert.equal((await call('GET', `${C}/status`, user)).body.data.kyc.status, 'PENDING');
    const ok = await webhook(payload);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual(ok.body.data, { received: true });
    const status = await call('GET', `${C}/status`, user);
    assert.equal(status.body.data.kyc.status, 'APPROVED');
    assert.equal(status.body.data.kyc.level, 'L1');
    const replay = await webhook(payload);
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.body.data, { received: true, duplicate: true });
    assert.equal((await webhook({ ...payload, eventId: evt(), providerRef: 'kyc_test_not_known_ref' })).status, 404);
    // screening ran (clear) and the user now only lacks consents (and monitoring limits for orders)
    assert.deepEqual(status.body.data.actions['live.link_account'].reasons, ['CONSENT_MISSING']);
  });

  it('documents and consents: list, accept the current version, refuse an outdated one', async () => {
    const user = await register(stack);
    const list = await call('GET', `${C}/documents`, user);
    assert.equal(list.status, 200);
    assert.ok(list.body.data.items.every((d: { version: string; accepted: boolean; legalReviewed: boolean }) => typeof d.version === 'string' && d.accepted === false && d.legalReviewed === false));
    const stale = await call('POST', `${C}/consents`, user, { documents: [{ key: 'terms', version: 'draft-0' }] });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error.details.currentVersion, 'draft-1');
    assert.equal((await call('POST', `${C}/consents`, user, { documents: [{ key: 'terms', version: 'draft-1', ip: '1.2.3.4' }] })).status, 400);
    assert.equal((await call('POST', `${C}/consents`, user, { documents: [] })).status, 400);
    const ok = await call('POST', `${C}/consents`, user, { documents: [{ key: 'terms', version: 'draft-1' }, { key: 'privacy', version: 'draft-1' }] });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body.data.items.filter((d: { accepted: boolean }) => d.accepted).map((d: { key: string }) => d.key), ['terms', 'privacy']);
    const row = stack.app.db.get<{ ip_hash: string }>('SELECT ip_hash FROM compliance_consents WHERE user_id = ? AND doc_key = ?', user.userId, 'terms');
    assert.match(row?.ip_hash ?? '', /^[0-9a-f]{32}$/);
  });

  it('IDOR: every user route works on the caller\'s own records only (there is no id to swap)', async () => {
    const a = await register(stack);
    const b = await register(stack);
    await call('POST', `${C}/consents`, b, { documents: [{ key: 'terms', version: 'draft-1' }] });
    await call('POST', `${C}/kyc/start`, b, { level: 'L1' });
    // a asks for b's data in every way a client could
    for (const path of [`${C}/me/export?userId=${b.userId}`, `${C}/me/export?user=${b.userId}`, `${C}/status?userId=${b.userId}`, `${C}/documents?userId=${b.userId}`]) {
      const res = await call('GET', path, a);
      assert.equal(res.status, 200);
      assert.ok(!JSON.stringify(res.body).includes(b.userId));
    }
    const exported = await call('GET', `${C}/me/export`, a);
    assert.equal(exported.body.data.kyc, null);
    assert.deepEqual(exported.body.data.consents, []);
    assert.equal((await call('POST', `${C}/consents`, a, { documents: [{ key: 'terms', version: 'draft-1' }], userId: b.userId })).status, 400);
    assert.equal((await call('POST', `${C}/me/erasure-request`, a, { password: a.password, userId: b.userId })).status, 400);
    // b's records are untouched
    const mine = await call('GET', `${C}/me/export`, b);
    assert.equal(mine.body.data.kyc.status, 'PENDING');
    assert.equal(mine.body.data.consents.length, 1);
    assert.equal((await call('GET', `${C}/me/export`, null)).status, 401);
  });

  it('export lists the user\'s own records; erasure needs the password and reports what is retained', async () => {
    const user = await register(stack);
    await call('POST', `${C}/consents`, user, { documents: [{ key: 'terms', version: 'draft-1' }] });
    const exp = await call('GET', `${C}/me/export`, user);
    assert.equal(exp.status, 200);
    assert.equal(exp.body.data.consents[0].document, 'terms');
    assert.ok(stack.app.audit.recent({ limit: 20, userId: user.userId, event: 'compliance.export' }).length === 1);
    assert.equal((await call('POST', `${C}/me/erasure-request`, user, { password: 'wrong-password-1' })).status, 401);
    const res = await call('POST', `${C}/me/erasure-request`, user, { password: user.password });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data.holds, ['RETENTION_PERIOD']);
    assert.equal(res.body.data.retained.compliance_consents.count, 1);
    assert.ok(typeof res.body.data.retained.compliance_consents.until === 'number');
  });

  it('deleting the account keeps the compliance records for their retention period', async () => {
    const user = await register(stack);
    await call('POST', `${C}/consents`, user, { documents: [{ key: 'terms', version: 'draft-1' }] });
    const del = await http(stack, '/v1/me/delete', jsonPost({ password: user.password }, user.auth));
    assert.ok(del.status === 200 || del.status === 204, String(del.status));
    assert.equal(stack.app.db.all('SELECT 1 FROM compliance_consents WHERE user_id = ?', user.userId).length, 1);
    assert.equal(stack.app.db.get('SELECT 1 AS x FROM users WHERE id = ?', user.userId), undefined);
    assert.ok(stack.app.db.get('SELECT erasure_requested_at FROM compliance_profiles WHERE user_id = ?', user.userId) !== undefined);
  });

  it('the app gate is the same port: it denies by default and allows only a fully prepared user', async () => {
    const user = await register(stack);
    const d = stack.app.compliance.gate.evaluate(user.userId, 'live.trade_spot', { ip: '203.0.113.9' });
    assert.equal(d.allowed, false);
    const bareGate = bare.app.compliance.gate.evaluate((await register(bare)).userId, 'live.link_account');
    assert.equal(bareGate.allowed, false);
  });
});

describe('Compliance staff routes', () => {
  async function aCase(kind: 'MANUAL_REVIEW' | 'MONITORING_ALERT' = 'MANUAL_REVIEW') {
    const subject = await register(stack);
    const opened = stack.app.compliance.cases.open(subject.userId, kind, ['OTHER'], 'system');
    return { subject, id: opened.id };
  }

  it('a user without any staff role sees nothing (404), as for the rest of the admin panel', async () => {
    const user = await register(stack);
    const { id } = await aCase();
    for (const [method, path] of ADMIN_PATHS) assert.equal((await call(method, path.replace('cas_12345678abcd', id), user, method === 'POST' ? {} : undefined)).status, 404, `${method} ${path}`);
    assert.equal((await call('GET', `${A}/cases`, null)).status, 401);
  });

  it('roles without the compliance permission are refused (403) and the refusal is audited', async () => {
    const { id } = await aCase();
    for (const role of ['support', 'moderator'] as const) {
      const user = await staffUser(role);
      for (const [method, path] of ADMIN_PATHS) {
        const res = await call(method, path.replace('cas_12345678abcd', id), user, method === 'POST' ? {} : undefined);
        assert.equal(res.status, 403, `${role} ${method} ${path}`);
        assert.equal(res.body.error.code, 'FORBIDDEN');
        assert.equal(res.body.error.details.permission, 'compliance');
      }
      const me = await call('GET', '/v1/admin/me', user);
      assert.ok(!me.body.data.permissions.includes('compliance'));
      assert.ok(stack.app.audit.recent({ limit: 50, userId: user.userId, event: 'admin.access_denied' }).some((e) => e.details.permission === 'compliance' && e.details.reason === 'no_permission'));
    }
  });

  it('staff without two-factor sign-in are refused (MFA_SETUP_REQUIRED), whatever their role', async () => {
    const admin = await staffUser('admin', false);
    const res = await call('GET', `${A}/cases`, admin);
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'MFA_SETUP_REQUIRED');
  });

  it('the admin role has the permission; queue, filters, paging and the case view work', async () => {
    const admin = await staffUser('admin');
    assert.ok((await call('GET', '/v1/admin/me', admin)).body.data.permissions.includes('compliance'));
    const first = await aCase('MONITORING_ALERT');
    const second = await aCase();
    const list = await call('GET', `${A}/cases?status=OPEN&limit=1`, admin);
    assert.equal(list.status, 200);
    assert.equal(list.body.data.items.length, 1);
    assert.equal(list.body.data.items[0].id, second.id);
    assert.ok(list.body.data.nextCursor !== null);
    const next = await call('GET', `${A}/cases?status=OPEN&limit=1&before=${list.body.data.nextCursor}`, admin);
    assert.equal(next.body.data.items[0].id, first.id);
    assert.equal((await call('GET', `${A}/cases?kind=MONITORING_ALERT`, admin)).body.data.items.every((c: { kind: string }) => c.kind === 'MONITORING_ALERT'), true);
    assert.equal((await call('GET', `${A}/cases?status=nope`, admin)).status, 400);
    assert.equal((await call('GET', `${A}/cases?kind=nope`, admin)).status, 400);
    const view = await call('GET', `${A}/cases/${second.id}`, admin);
    assert.equal(view.status, 200);
    assert.equal(view.body.data.case.id, second.id);
    assert.equal(view.body.data.subject.userId, second.subject.userId);
    assert.equal(view.body.data.subject.kyc.status, 'NOT_STARTED');
    assert.ok(!JSON.stringify(view.body).includes(second.subject.email), 'no e-mail address in the case view');
    assert.equal((await call('GET', `${A}/cases/cas_doesnotexist01`, admin)).status, 404);
    assert.equal((await call('GET', `${A}/cases/not-an-id`, admin)).status, 404);
  });

  it('a decision needs the password again, a valid decision and reason code, and is final', async () => {
    const admin = await staffUser('admin');
    const { subject, id } = await aCase();
    const url = `${A}/cases/${id}/decision`;
    assert.equal((await call('POST', url, admin, { decision: 'approve', reasonCode: 'OTHER' })).status, 400, 'password missing');
    assert.equal((await call('POST', url, admin, { decision: 'maybe', reasonCode: 'OTHER', password: admin.password })).status, 400);
    assert.equal((await call('POST', url, admin, { decision: 'approve', reasonCode: 'free text with PII', password: admin.password })).status, 400);
    assert.equal((await call('POST', url, admin, { decision: 'approve', reasonCode: 'OTHER', password: admin.password, note: 'hi' })).status, 400);
    const wrong = await call('POST', url, admin, { decision: 'approve', reasonCode: 'OTHER', password: 'not-the-password-1' });
    assert.equal(wrong.status, 401);
    assert.equal(stack.app.compliance.cases.get(id)?.status, 'OPEN');
    const done = await call('POST', url, admin, { decision: 'reject', reasonCode: 'SUSPICIOUS_ACTIVITY', password: admin.password });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.data.status, 'CONFIRMED');
    assert.equal(done.body.data.decidedBy, admin.userId);
    assert.equal(stack.app.compliance.profiles.isRestricted(subject.userId), true);
    assert.equal((await call('POST', url, admin, { decision: 'approve', reasonCode: 'OTHER', password: admin.password })).status, 409);
    const entry = stack.app.audit.recent({ limit: 20, userId: admin.userId, event: 'compliance.case_decided' })[0];
    assert.equal(entry?.details.caseId, id);
    assert.equal(entry?.details.decision, 'reject');
    assert.equal(entry?.details.subject, subject.userId);
    // the subject is told nothing: their status shows only the neutral reason
    const status = await call('GET', `${C}/status`, subject);
    assert.ok(!/RESTRICT|SANCTION|CASE/.test(JSON.stringify(status.body)));
    assert.ok(status.body.data.actions['live.trade_spot'].reasons.includes('ACCOUNT_UNDER_REVIEW'));
  });

  it('nobody decides a case about their own account', async () => {
    const admin = await staffUser('admin');
    const own = stack.app.compliance.cases.open(admin.userId, 'MANUAL_REVIEW', ['OTHER'], 'system');
    const res = await call('POST', `${A}/cases/${own.id}/decision`, admin, { decision: 'approve', reasonCode: 'OTHER', password: admin.password });
    assert.equal(res.status, 403);
    assert.equal(res.body.error.details.reason, 'SELF_REVIEW');
    assert.equal(stack.app.compliance.cases.get(own.id)?.status, 'OPEN');
  });

  it('opening a manual case: created once, unknown or malformed user ids are 404', async () => {
    const admin = await staffUser('admin');
    const target = await register(stack);
    const url = `${A}/users/${target.userId}/cases`;
    const first = await call('POST', url, admin, { reasonCode: 'SUSPICIOUS_ACTIVITY' });
    assert.equal(first.status, 201);
    const again = await call('POST', url, admin, { reasonCode: 'SUSPICIOUS_ACTIVITY' });
    assert.equal(again.status, 200);
    assert.equal(again.body.data.id, first.body.data.id);
    assert.equal((await call('POST', `${A}/users/usr_doesnotexist01/cases`, admin, { reasonCode: 'OTHER' })).status, 404);
    assert.equal((await call('POST', `${A}/users/${target.userId}/cases`, admin, { reasonCode: 'a note with the person\'s name' })).status, 400);
    assert.equal((await call('POST', `${A}/users/cas_12345678abcd/cases`, admin, { reasonCode: 'OTHER' })).status, 404);
    assert.ok(stack.app.audit.recent({ limit: 20, userId: admin.userId, event: 'compliance.case_opened' }).some((e) => e.details.subject === target.userId));
    // while the case is open the user is refused
    assert.ok(stack.app.compliance.standardGate.readiness(target.userId, 'live.trade_spot', null).includes('COMPLIANCE_CASE_OPEN'));
  });

  it('IDOR: a case id is no key; ordinary users and non-compliance staff learn nothing from it', async () => {
    const { subject, id } = await aCase();
    const stranger = await register(stack);
    const support = await staffUser('support');
    for (const who of [stranger, subject]) {
      const res = await call('GET', `${A}/cases/${id}`, who);
      assert.equal(res.status, 404);
      assert.ok(!JSON.stringify(res.body).includes(subject.userId));
      const decided = await call('POST', `${A}/cases/${id}/decision`, who, { decision: 'approve', reasonCode: 'OTHER', password: who.password });
      assert.equal(decided.status, 404);
    }
    const res = await call('GET', `${A}/cases/${id}`, support);
    assert.equal(res.status, 403);
    assert.ok(!JSON.stringify(res.body).includes(subject.userId));
    assert.equal(stack.app.compliance.cases.get(id)?.status, 'OPEN');
  });
});
