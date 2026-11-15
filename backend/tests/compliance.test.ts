/**
 * Compliance layer (KYC/AML readiness): the gate, identity states, the signed webhook, screening,
 * cases, monitoring, consents, privacy and the audit trail. Real SQLite (in memory), manual clock.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Decimal } from '../src/common/decimal.ts';
import { AppError } from '../src/common/errors.ts';
import { createCompliance, defaultProviders } from '../src/compliance/compliance-service.ts';
import { defaultComplianceConfig } from '../src/compliance/config.ts';
import { DEFAULT_CONSENT_DOCUMENTS } from '../src/compliance/consent.ts';
import type { ComplianceAction, DenyReason } from '../src/compliance/gate.ts';
import { COMPLIANCE_ACTIONS, DENY_REASONS, DenyAllGate, toPublicReasons } from '../src/compliance/gate.ts';
import { KYC_TRANSITIONS } from '../src/compliance/kyc-service.ts';
import { DenyAllMonitor } from '../src/compliance/monitoring.ts';
import { NullGeoIpProvider, NullKycProvider, NullScreeningProvider } from '../src/compliance/providers.ts';
import type { KycStatus } from '../src/compliance/providers.ts';
import { StandardComplianceGate } from '../src/compliance/standard-gate.ts';
import type { StandardGateParts } from '../src/compliance/standard-gate.ts';
import { signWebhook } from '../src/compliance/webhook-signature.ts';
import type { World } from './compliance-support.ts';
import { addUser, ALLOWED, DENIED, deliver, liveConfig, makeWorld, OTHER, readyUser, reasonsOf } from './compliance-support.ts';
import { SIGNATURE_HEADER } from './compliance-test-providers.ts';

const SPOT: ComplianceAction = 'live.trade_spot';
const DERIV: ComplianceAction = 'live.trade_derivatives';
const LINK: ComplianceAction = 'live.link_account';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

async function expectCode(promise: Promise<unknown> | (() => unknown), code: string, status?: number): Promise<AppError> {
  try {
    await (typeof promise === 'function' ? promise() : promise);
  } catch (error) {
    assert.ok(error instanceof AppError, `expected AppError, got ${String(error)}`);
    assert.equal(error.code, code);
    if (status !== undefined) assert.equal(error.httpStatus, status);
    return error;
  }
  throw new Error(`expected ${code}`);
}

function decisions(w: World, userId: string, kind?: string): Array<{ kind: string; outcome: string; actor: string }> {
  return w.db.all<{ kind: string; outcome: string; actor: string }>('SELECT kind, outcome, actor FROM compliance_decisions WHERE user_id = ? ORDER BY seq', userId).filter((d) => kind === undefined || d.kind === kind);
}
const auditEvents = (w: World): string[] => w.audit.recent({ limit: 500 }).map((e) => e.event);

describe('Gate: default deny', () => {
  it('the default wiring (disabled, Null providers) denies every live action for everybody', () => {
    const w = makeWorld(defaultComplianceConfig());
    const userId = addUser(w.db, w.clock);
    const bare = createCompliance({ db: w.db, clock: w.clock, audit: () => undefined, config: defaultComplianceConfig(), newId: () => 'x'.repeat(12), ipHash: () => 'h' });
    for (const action of COMPLIANCE_ACTIONS) {
      for (const gate of [bare.gate, w.c.gate]) {
        const d = gate.evaluate(userId, action);
        assert.equal(d.allowed, false, action);
        assert.ok(!d.allowed && d.reasons.includes('LIVE_TRADING_DISABLED'));
      }
    }
    assert.deepEqual(Object.keys(defaultProviders()).sort(), ['geoIp', 'kyc', 'screening']);
    for (const p of Object.values(defaultProviders())) assert.equal(p.kind, 'none');
  });

  it('DenyAllGate and DenyAllMonitor refuse everything', () => {
    const gate = new DenyAllGate(() => 5);
    for (const action of COMPLIANCE_ACTIONS) assert.deepEqual(gate.evaluate('usr_x', action), { allowed: false, action, evaluatedAt: 5, reasons: ['LIVE_TRADING_DISABLED'] });
    assert.equal(new DenyAllMonitor().assessOrder().allowed, false);
  });

  it('with live enabled but the Null providers nobody gets through: identity, jurisdiction and screening can not be satisfied', async () => {
    const w = makeWorld(liveConfig());
    const bare = createCompliance({ db: w.db, clock: w.clock, audit: () => undefined, config: liveConfig(), newId: () => 'x'.repeat(12), ipHash: () => 'h', providers: { kyc: new NullKycProvider(), screening: new NullScreeningProvider(), geoIp: new NullGeoIpProvider() } });
    const userId = addUser(w.db, w.clock);
    await expectCode(bare.kyc.start(userId, 'L1', null), 'FEATURE_DISABLED', 503);
    assert.equal(bare.kyc.status(userId), 'NOT_STARTED');
    const d = bare.gate.evaluate(userId, SPOT);
    assert.ok(!d.allowed);
    for (const reason of ['KYC_NOT_STARTED', 'AGE_NOT_VERIFIED', 'JURISDICTION_UNKNOWN', 'SANCTIONS_NOT_SCREENED', 'CONSENT_MISSING'] as DenyReason[]) assert.ok(d.reasons.includes(reason), reason);
  });

  it('an unknown user is refused', () => {
    const w = makeWorld();
    assert.deepEqual(reasonsOf(w, 'usr_nobody0001', SPOT), ['USER_NOT_FOUND']);
  });

  it('a ready user is allowed link and spot; derivatives need level L2 and the derivatives disclosure', async () => {
    const w = makeWorld();
    const userId = await readyUser(w);
    assert.deepEqual(reasonsOf(w, userId, LINK), []);
    assert.deepEqual(reasonsOf(w, userId, SPOT), []);
    assert.deepEqual([...reasonsOf(w, userId, DERIV)].sort(), ['CONSENT_MISSING', 'KYC_LEVEL_INSUFFICIENT']);
    const l2 = await readyUser(w, { level: 'L2' });
    assert.deepEqual(reasonsOf(w, l2, DERIV), [], 'readyUser accepts every document for L2');
    w.db.run("DELETE FROM compliance_consents WHERE user_id = ? AND doc_key = 'derivatives_risk'", l2);
    assert.deepEqual([...reasonsOf(w, l2, DERIV)], ['CONSENT_MISSING']);
    const derivatives = w.c.consents.list(l2).find((d) => d.key === 'derivatives_risk');
    w.c.consents.accept(l2, [{ key: 'derivatives_risk', version: derivatives?.version ?? '' }], null);
    assert.deepEqual(reasonsOf(w, l2, DERIV), []);
    const ok = w.c.gate.evaluate(l2, DERIV);
    assert.equal(ok.allowed, true);
  });

  it('an internal failure is a refusal (GATE_ERROR), never an allowance', async () => {
    const w = makeWorld();
    const userId = await readyUser(w);
    const parts = { db: w.db, clock: w.clock, config: liveConfig(), audit: () => undefined, kyc: { get: () => { throw new Error('boom'); } } } as unknown as StandardGateParts;
    const gate = new StandardComplianceGate(parts);
    const d = gate.evaluate(userId, SPOT);
    assert.deepEqual(d.allowed ? [] : d.reasons, ['GATE_ERROR']);
  });

  it('every documented deny reason is a stable, unique machine code', () => {
    assert.equal(new Set(DENY_REASONS).size, DENY_REASONS.length);
    assert.ok(DENY_REASONS.every((r) => /^[A-Z][A-Z0-9_]+$/.test(r)));
  });
});

describe('Gate: each deny reason', () => {
  it('LIVE_TRADING_DISABLED: the master switch alone refuses a user who is otherwise ready', async () => {
    const w = makeWorld();
    const userId = await readyUser(w);
    const off = w.rebuild({ config: liveConfig({ liveEnabled: false }) });
    const d = off.gate.evaluate(userId, SPOT);
    assert.deepEqual(d.allowed ? [] : d.reasons, ['LIVE_TRADING_DISABLED']);
  });

  it('ACCOUNT_SUSPENDED and ACCOUNT_RESTRICTED', async () => {
    const w = makeWorld();
    const a = await readyUser(w);
    w.db.run('UPDATE users SET suspended_at = ? WHERE id = ?', w.clock.now(), a);
    assert.deepEqual(reasonsOf(w, a, SPOT), ['ACCOUNT_SUSPENDED']);
    const b = await readyUser(w);
    w.c.profiles.restrict(b, 'POLICY_VIOLATION', 'staff');
    assert.deepEqual(reasonsOf(w, b, SPOT), ['ACCOUNT_RESTRICTED']);
    w.c.profiles.lift(b, 'OTHER', 'staff');
    assert.deepEqual(reasonsOf(w, b, SPOT), []);
  });

  it('KYC_NOT_STARTED, KYC_PENDING, KYC_REJECTED, KYC_EXPIRED, KYC_LEVEL_INSUFFICIENT', async () => {
    const w = makeWorld();
    const userId = addUser(w.db, w.clock);
    assert.ok(reasonsOf(w, userId, SPOT).includes('KYC_NOT_STARTED'));
    await w.c.kyc.start(userId, 'L1', null);
    assert.ok(reasonsOf(w, userId, SPOT).includes('KYC_PENDING'));
    await deliver(w, userId, { status: 'REJECTED', reasonCodes: ['DOCUMENT_UNREADABLE'] });
    assert.ok(reasonsOf(w, userId, SPOT).includes('KYC_REJECTED'));
    await w.c.kyc.start(userId, 'L1', null);
    await deliver(w, userId, { status: 'APPROVED', level: 'L1', country: ALLOWED, ageVerified: true, expiresAt: w.clock.now() + HOUR });
    w.clock.advance(2 * HOUR);
    assert.ok(reasonsOf(w, userId, SPOT).includes('KYC_EXPIRED'));
    const l1 = await readyUser(w);
    assert.ok(reasonsOf(w, l1, DERIV).includes('KYC_LEVEL_INSUFFICIENT'));
  });

  it('AGE_NOT_VERIFIED: only the KYC result counts; a self-declared age never unlocks', async () => {
    const w = makeWorld();
    const userId = addUser(w.db, w.clock);
    // The user "declares" an age in every place the system could look.
    w.db.run('INSERT INTO user_settings (user_id, data, updated_at) VALUES (?, ?, ?)', userId, JSON.stringify({ age: 45, birthDate: '1980-01-01', over18: true, isAdult: true }), w.clock.now());
    await w.c.kyc.start(userId, 'L1', null);
    await deliver(w, userId, { status: 'APPROVED', level: 'L1', country: ALLOWED, ageVerified: false });
    w.c.consents.accept(userId, w.c.consents.list(userId).filter((d) => d.key !== 'derivatives_risk').map((d) => ({ key: d.key, version: d.version })), null);
    assert.deepEqual(reasonsOf(w, userId, SPOT), ['AGE_NOT_VERIFIED']);
    assert.equal(w.c.kyc.get(userId)?.ageVerified, false);
  });

  it('jurisdiction: unknown, not allowed, denied; an empty allow-list allows nobody', async () => {
    const w = makeWorld();
    const unknown = await readyUser(w, { country: 'ZZ' });
    assert.deepEqual(reasonsOf(w, unknown, SPOT), ['JURISDICTION_NOT_ALLOWED']);
    const denied = await readyUser(w, { country: DENIED });
    assert.deepEqual(reasonsOf(w, denied, SPOT), ['JURISDICTION_DENIED']);
    const noCountry = addUser(w.db, w.clock);
    await w.c.kyc.start(noCountry, 'L1', null);
    await deliver(w, noCountry, { status: 'APPROVED', level: 'L1', country: null, ageVerified: true });
    assert.ok(reasonsOf(w, noCountry, SPOT).includes('JURISDICTION_UNKNOWN'));
    const empty = w.rebuild({ config: liveConfig({ allowedCountries: [] }) });
    const ok = await readyUser(w);
    const d = empty.gate.evaluate(ok, SPOT);
    assert.deepEqual(d.allowed ? [] : d.reasons, ['JURISDICTION_NOT_ALLOWED']);
  });

  it('the deny-list always wins over the allow-list', async () => {
    const w = makeWorld();
    const userId = await readyUser(w);
    const both = w.rebuild({ config: liveConfig({ allowedCountries: [ALLOWED, DENIED], deniedCountries: [ALLOWED] }) });
    const d = both.gate.evaluate(userId, SPOT);
    assert.deepEqual(d.allowed ? [] : d.reasons, ['JURISDICTION_DENIED']);
  });

  it('GeoIP is only an additional deny signal: it can refuse, never grant', async () => {
    const w = makeWorld();
    const userId = await readyUser(w);
    w.geoProvider.countries.set('203.0.113.1', DENIED);
    w.geoProvider.countries.set('203.0.113.2', ALLOWED);
    w.geoProvider.countries.set('203.0.113.3', OTHER);
    assert.deepEqual(reasonsOf(w, userId, SPOT, '203.0.113.1'), ['GEO_IP_DENIED']);
    assert.deepEqual(reasonsOf(w, userId, SPOT, '203.0.113.2'), []);
    assert.deepEqual(reasonsOf(w, userId, SPOT, '203.0.113.3'), [], 'an IP outside the allow-list is not by itself a refusal');
    assert.deepEqual(reasonsOf(w, userId, SPOT), [], 'no address, no signal');
    w.geoProvider.fail = true;
    assert.deepEqual(reasonsOf(w, userId, SPOT, '203.0.113.2'), ['GEO_IP_LOOKUP_FAILED']);
    w.geoProvider.fail = false;
    // An allow-listed IP does not rescue a user whose KYC country is not allowed.
    const wrongCountry = await readyUser(w, { country: OTHER });
    assert.deepEqual(reasonsOf(w, wrongCountry, SPOT, '203.0.113.2'), ['JURISDICTION_NOT_ALLOWED']);
  });

  it('sanctions: not screened, stale, potential match, match, open case', async () => {
    const w = makeWorld();
    const userId = await readyUser(w);
    assert.deepEqual(reasonsOf(w, userId, SPOT), []);
    w.clock.advance(73 * HOUR);
    assert.deepEqual(reasonsOf(w, userId, SPOT), ['SANCTIONS_SCREENING_STALE']);
    await w.c.screening.screenUser(userId, 'PERIODIC');
    assert.deepEqual(reasonsOf(w, userId, SPOT), [], 're-screened');
    w.db.run("UPDATE compliance_screening SET status = 'POTENTIAL_MATCH' WHERE user_id = ?", userId);
    assert.deepEqual(reasonsOf(w, userId, SPOT), ['SANCTIONS_REVIEW_PENDING']);
    w.db.run("UPDATE compliance_screening SET status = 'MATCH' WHERE user_id = ?", userId);
    assert.deepEqual(reasonsOf(w, userId, SPOT), ['SANCTIONS_MATCH']);
    w.db.run("UPDATE compliance_screening SET status = 'CLEAR' WHERE user_id = ?", userId);
    w.c.cases.open(userId, 'MANUAL_REVIEW', ['OTHER'], 'usr_staff00001');
    assert.deepEqual(reasonsOf(w, userId, SPOT), ['COMPLIANCE_CASE_OPEN']);
    const noScreening = addUser(w.db, w.clock);
    assert.ok(reasonsOf(w, noScreening, SPOT).includes('SANCTIONS_NOT_SCREENED'));
  });

  it('consents: missing, then outdated after a version change, then accepted again', async () => {
    const w = makeWorld();
    const userId = addUser(w.db, w.clock);
    assert.ok(reasonsOf(w, userId, SPOT).includes('CONSENT_MISSING'));
    const ready = await readyUser(w);
    assert.ok(!reasonsOf(w, ready, SPOT).includes('CONSENT_MISSING'));
    const bumped = DEFAULT_CONSENT_DOCUMENTS.map((d) => (d.key === 'terms' ? { ...d, version: 'draft-2' } : d));
    const w2 = w.rebuild({ documents: bumped });
    const d = w2.gate.evaluate(ready, SPOT);
    assert.deepEqual(d.allowed ? [] : d.reasons, ['CONSENT_OUTDATED']);
    w2.consents.accept(ready, [{ key: 'terms', version: 'draft-2' }], null);
    assert.equal(w2.gate.evaluate(ready, SPOT).allowed, true);
  });

  it('MONITORING_NOT_CONFIGURED: spot and derivatives need limits; linking does not', async () => {
    const w = makeWorld(liveConfig({ monitor: { maxOrderNotional: Decimal.ZERO, maxDailyNotional: Decimal.ZERO, maxOrdersPerHour: 0 } }));
    const userId = await readyUser(w);
    assert.deepEqual(reasonsOf(w, userId, SPOT), ['MONITORING_NOT_CONFIGURED']);
    assert.deepEqual(reasonsOf(w, userId, LINK), []);
  });

  it('AML reasons are never shown to the user as such', () => {
    assert.deepEqual(toPublicReasons(['SANCTIONS_MATCH', 'COMPLIANCE_CASE_OPEN', 'ACCOUNT_RESTRICTED', 'KYC_PENDING', 'SANCTIONS_NOT_SCREENED']), ['ACCOUNT_UNDER_REVIEW', 'KYC_PENDING']);
  });
});

describe('Identity: states and transitions', () => {
  it('the transition table matches the documented state machine', () => {
    const expected: Record<KycStatus, KycStatus[]> = { NOT_STARTED: ['PENDING'], PENDING: ['APPROVED', 'REJECTED', 'EXPIRED'], APPROVED: ['EXPIRED', 'REJECTED', 'PENDING'], REJECTED: ['PENDING'], EXPIRED: ['PENDING'] };
    assert.deepEqual(KYC_TRANSITIONS, expected);
  });

  it('start: NOT_STARTED -> PENDING; a second start while pending, or at an approved level, is refused', async () => {
    const w = makeWorld();
    const userId = addUser(w.db, w.clock);
    assert.equal(w.c.kyc.status(userId), 'NOT_STARTED');
    const started = await w.c.kyc.start(userId, 'L1', '198.51.100.1');
    assert.equal(started.status, 'PENDING');
    assert.ok(started.redirectUrl?.startsWith('https://'));
    await expectCode(w.c.kyc.start(userId, 'L1', null), 'INVALID_REQUEST', 409);
    await deliver(w, userId, { status: 'APPROVED', level: 'L1', country: ALLOWED, ageVerified: true });
    await expectCode(w.c.kyc.start(userId, 'L1', null), 'INVALID_REQUEST', 409);
    // an upgrade to L2 starts a new session and suspends the approval until it is decided
    await w.c.kyc.start(userId, 'L2', null);
    assert.equal(w.c.kyc.status(userId), 'PENDING');
  });

  it('webhook moves: PENDING to each outcome; APPROVED to REJECTED / EXPIRED; terminal states do not jump to APPROVED', async () => {
    const w = makeWorld();
    for (const to of ['APPROVED', 'REJECTED', 'EXPIRED'] as const) {
      const userId = addUser(w.db, w.clock);
      await w.c.kyc.start(userId, 'L1', null);
      await deliver(w, userId, { status: to, level: 'L1', country: ALLOWED, ageVerified: true });
      assert.equal(w.c.kyc.status(userId), to);
    }
    const revoked = await readyUser(w);
    w.clock.advance(1000);
    await deliver(w, revoked, { status: 'REJECTED', reasonCodes: ['FRAUD_SUSPECTED'] });
    assert.equal(w.c.kyc.status(revoked), 'REJECTED');
    assert.equal(w.c.kyc.get(revoked)?.level, null, 'a revoked approval leaves no level');
    assert.deepEqual(w.c.kyc.get(revoked)?.reasonCodes, ['FRAUD_SUSPECTED']);
    const expired = await readyUser(w);
    w.clock.advance(1000);
    await deliver(w, expired, { status: 'EXPIRED' });
    assert.equal(w.c.kyc.status(expired), 'EXPIRED');
    // illegal: REJECTED / EXPIRED -> APPROVED without a new session; anything -> PENDING by webhook
    for (const id of [revoked, expired]) {
      w.clock.advance(1000);
      await assert.rejects(deliver(w, id, { status: 'APPROVED', level: 'L1', country: ALLOWED, ageVerified: true }), (e: AppError) => e.httpStatus === 409 && e.details?.reason === 'ILLEGAL_TRANSITION');
      assert.notEqual(w.c.kyc.status(id), 'APPROVED');
    }
    const approved = await readyUser(w);
    w.clock.advance(1000);
    await assert.rejects(deliver(w, approved, { status: 'PENDING' }), (e: AppError) => e.details?.reason === 'ILLEGAL_TRANSITION');
    assert.equal(w.c.kyc.status(approved), 'APPROVED');
  });

  it('a restart after REJECTED or EXPIRED creates a new session and the old reference stops working', async () => {
    const w = makeWorld();
    const userId = addUser(w.db, w.clock);
    await w.c.kyc.start(userId, 'L1', null);
    const first = w.kycProvider.refOf(userId);
    await deliver(w, userId, { status: 'REJECTED' });
    await w.c.kyc.start(userId, 'L1', null);
    const second = w.kycProvider.refOf(userId);
    assert.notEqual(first, second);
    await assert.rejects(deliver(w, userId, { status: 'APPROVED', level: 'L1', country: ALLOWED, ageVerified: true, providerRef: first }), (e: AppError) => e.httpStatus === 404);
    assert.equal(w.c.kyc.status(userId), 'PENDING');
  });

  it('an older event than the last one applied is ignored', async () => {
    const w = makeWorld();
    const userId = addUser(w.db, w.clock);
    await w.c.kyc.start(userId, 'L1', null);
    const t = w.clock.now();
    await deliver(w, userId, { status: 'APPROVED', level: 'L1', country: ALLOWED, ageVerified: true, occurredAt: t });
    const late = await deliver(w, userId, { status: 'REJECTED', occurredAt: t - 5000 });
    assert.deepEqual(late.result, { kind: 'ignored', reason: 'STALE_EVENT' });
    assert.equal(w.c.kyc.status(userId), 'APPROVED');
  });

  it('expiry: the gate refuses at the expiry time, the sweeper then records EXPIRED; the default validity applies when the provider gives none', async () => {
    const w = makeWorld(liveConfig({ kycValidityMs: 10 * DAY }));
    const userId = await readyUser(w);
    assert.equal(w.c.kyc.get(userId)?.expiresAt, w.clock.now() + 10 * DAY);
    w.clock.advance(10 * DAY - 1);
    assert.deepEqual(reasonsOf(w, userId, SPOT).includes('KYC_EXPIRED'), false);
    w.clock.advance(1);
    assert.equal(w.c.kyc.get(userId)?.status, 'EXPIRED', 'read-time expiry');
    assert.ok(reasonsOf(w, userId, SPOT).includes('KYC_EXPIRED'));
    assert.equal(w.c.kyc.expireDue(), 1);
    assert.equal(w.db.get<{ status: string }>('SELECT status FROM compliance_kyc WHERE user_id = ?', userId)?.status, 'EXPIRED');
    assert.ok(decisions(w, userId, 'KYC_STATUS').some((d) => d.outcome === 'APPROVED>EXPIRED' && d.actor === 'system'));
    assert.equal(w.c.kyc.expireDue(), 0);
    // a user can verify again
    await w.c.kyc.start(userId, 'L1', null);
    assert.equal(w.c.kyc.status(userId), 'PENDING');
  });

  it('a provider-supplied expiry in the past is not trusted; the default validity is used', async () => {
    const w = makeWorld();
    const userId = addUser(w.db, w.clock);
    await w.c.kyc.start(userId, 'L1', null);
    await deliver(w, userId, { status: 'APPROVED', level: 'L1', country: ALLOWED, ageVerified: true, expiresAt: w.clock.now() - 1000 });
    assert.ok((w.c.kyc.get(userId)?.expiresAt ?? 0) > w.clock.now());
  });

  it('only whitelisted fields are kept: reason codes come from a fixed vocabulary, the country is ISO alpha-2', async () => {
    const w = makeWorld();
    const userId = addUser(w.db, w.clock);
    await w.c.kyc.start(userId, 'L1', null);
    await deliver(w, userId, { status: 'APPROVED', level: 'L1', country: 'aa ', ageVerified: true, reasonCodes: ['DOCUMENT_OK', 'OK_CODE', 'P1234567', 'Jane Doe passport 123456', 'lowercase', 'X'.repeat(80)] });
    const record = w.c.kyc.get(userId);
    assert.equal(record?.country, 'AA');
    assert.deepEqual(record?.reasonCodes, ['DOCUMENT_OK', 'OTHER_PROVIDER_REASON'], 'unknown code-shaped values collapse, free text is dropped');
  });
});

describe('Webhook: signature and replay protection', () => {
  async function pending(w: World) {
    const userId = addUser(w.db, w.clock);
    await w.c.kyc.start(userId, 'L1', null);
    return { userId, ref: w.kycProvider.refOf(userId) };
  }
  const approve = (ref: string, eventId: string, now: number) => ({ eventId, providerRef: ref, status: 'APPROVED' as const, level: 'L1' as const, country: ALLOWED, ageVerified: true, occurredAt: now });

  it('refuses a missing, malformed, wrong-secret or tampered signature and changes nothing', async () => {
    const w = makeWorld();
    const { userId, ref } = await pending(w);
    const good = w.kycProvider.delivery(approve(ref, 'evt_sig_1', w.clock.now()), { timestampSeconds: Math.floor(w.clock.now() / 1000) });
    const cases: Array<[string, string, Record<string, string>]> = [
      ['missing header', good.rawBody, {}],
      ['malformed header', good.rawBody, { [SIGNATURE_HEADER]: 'v1=zz' }],
      ['wrong secret', good.rawBody, w.kycProvider.delivery(approve(ref, 'evt_sig_1', w.clock.now()), { secret: 'another-secret-another-secret-another', timestampSeconds: Math.floor(w.clock.now() / 1000) }).headers],
      ['tampered body', good.rawBody.replace('"L1"', '"L2"'), good.headers],
      ['re-serialised body (different bytes)', JSON.stringify(JSON.parse(good.rawBody), null, 1), good.headers],
      ['timestamp edited after signing', good.rawBody, { [SIGNATURE_HEADER]: good.headers[SIGNATURE_HEADER]?.replace(/t=\d+/, `t=${Math.floor(w.clock.now() / 1000) + 5}`) ?? '' }],
    ];
    for (const [label, body, headers] of cases) {
      await assert.rejects(w.c.kyc.handleWebhook(body, headers, null), (e: AppError) => e.httpStatus === 401 && e.code === 'UNAUTHORIZED', label);
    }
    assert.equal(w.c.kyc.status(userId), 'PENDING');
    assert.equal(w.db.all('SELECT * FROM compliance_webhook_events').length, 0);
    assert.equal((await w.c.kyc.handleWebhook(good.rawBody, good.headers, null)).kind, 'applied');
  });

  it('refuses a validly signed delivery that is too old (or from the future)', async () => {
    const w = makeWorld();
    const { userId, ref } = await pending(w);
    const now = Math.floor(w.clock.now() / 1000);
    for (const t of [now - 301, now + 301, now - 86_400]) {
      const d = w.kycProvider.delivery(approve(ref, `evt_old_${t}`, w.clock.now()), { timestampSeconds: t });
      await assert.rejects(w.c.kyc.handleWebhook(d.rawBody, d.headers, null), (e: AppError) => e.httpStatus === 400 && e.details?.reason === 'STALE_TIMESTAMP');
    }
    const edge = w.kycProvider.delivery(approve(ref, 'evt_edge', w.clock.now()), { timestampSeconds: now - 299 });
    assert.equal((await w.c.kyc.handleWebhook(edge.rawBody, edge.headers, null)).kind, 'applied');
    assert.equal(w.c.kyc.status(userId), 'APPROVED');
  });

  it('replay: the same event id is a no-op the second time, also when an attacker replays an old APPROVED after a rejection', async () => {
    const w = makeWorld();
    const { userId, ref } = await pending(w);
    const d1 = w.kycProvider.delivery(approve(ref, 'evt_replay_1', w.clock.now()), { timestampSeconds: Math.floor(w.clock.now() / 1000) });
    assert.equal((await w.c.kyc.handleWebhook(d1.rawBody, d1.headers, null)).kind, 'applied');
    const before = decisions(w, userId).length;
    assert.deepEqual(await w.c.kyc.handleWebhook(d1.rawBody, d1.headers, null), { kind: 'duplicate' });
    assert.equal(decisions(w, userId).length, before, 'a replay writes no decision');
    w.clock.advance(1000);
    await deliver(w, userId, { status: 'REJECTED', reasonCodes: ['FRAUD_SUSPECTED'] });
    assert.equal(w.c.kyc.status(userId), 'REJECTED');
    assert.deepEqual(await w.c.kyc.handleWebhook(d1.rawBody, d1.headers, null), { kind: 'duplicate' });
    assert.equal(w.c.kyc.status(userId), 'REJECTED', 'the captured approval does not revive');
    assert.ok(auditEvents(w).includes('compliance.webhook_rejected'));
  });

  it('refuses an unknown reference (404) and a malformed payload (400)', async () => {
    const w = makeWorld();
    await pending(w);
    const unknown = w.kycProvider.delivery(approve('kyc_test_unknown_ref', 'evt_unknown', w.clock.now()), { timestampSeconds: Math.floor(w.clock.now() / 1000) });
    await assert.rejects(w.c.kyc.handleWebhook(unknown.rawBody, unknown.headers, null), (e: AppError) => e.httpStatus === 404);
    const body = '{"not":"an event"}';
    const headers = { [SIGNATURE_HEADER]: signWebhook('test-only-webhook-secret-0123456789abcdef', body, Math.floor(w.clock.now() / 1000)) };
    await assert.rejects(w.c.kyc.handleWebhook(body, headers, null), (e: AppError) => e.httpStatus === 400 && e.details?.reason === 'MALFORMED_PAYLOAD');
    const notJson = 'not json';
    await assert.rejects(w.c.kyc.handleWebhook(notJson, { [SIGNATURE_HEADER]: signWebhook('test-only-webhook-secret-0123456789abcdef', notJson, Math.floor(w.clock.now() / 1000)) }, null), (e: AppError) => e.httpStatus === 400);
  });

  it('the Null provider refuses every webhook', async () => {
    const w = makeWorld();
    const bare = createCompliance({ db: w.db, clock: w.clock, audit: () => undefined, config: liveConfig(), newId: () => 'y'.repeat(12), ipHash: () => 'h' });
    await assert.rejects(bare.kyc.handleWebhook('{}', { [SIGNATURE_HEADER]: signWebhook('anything-anything-anything-anything', '{}', Math.floor(w.clock.now() / 1000)) }, null), (e: AppError) => e.httpStatus === 401);
  });

  it('a webhook can only change the user that owns the reference', async () => {
    const w = makeWorld();
    const a = await pending(w);
    const b = await pending(w);
    await deliver(w, a.userId, { status: 'APPROVED', level: 'L1', country: ALLOWED, ageVerified: true });
    assert.equal(w.c.kyc.status(a.userId), 'APPROVED');
    assert.equal(w.c.kyc.status(b.userId), 'PENDING');
  });
});

describe('Sanctions screening', () => {
  it('runs on KYC approval with no personal data, and nothing is "clear" before that', async () => {
    const w = makeWorld();
    const userId = addUser(w.db, w.clock);
    await w.c.kyc.start(userId, 'L1', null);
    assert.equal(w.c.screening.get(userId), null);
    await deliver(w, userId, { status: 'APPROVED', level: 'L1', country: ALLOWED, ageVerified: true });
    assert.equal(w.screeningProvider.calls.length, 1);
    assert.deepEqual(Object.keys(w.screeningProvider.calls[0] ?? {}).sort(), ['country', 'kycProviderRef', 'userId']);
    assert.equal(w.c.screening.get(userId)?.status, 'CLEAR');
  });

  it('a Null screening provider leaves the user unscreened, which the gate refuses', async () => {
    const w = makeWorld();
    const nullScreening = w.rebuild({ providers: { kyc: w.kycProvider, screening: new NullScreeningProvider(), geoIp: w.geoProvider } });
    const userId = addUser(w.db, w.clock);
    await nullScreening.kyc.start(userId, 'L1', null);
    const ref = w.kycProvider.refOf(userId);
    const d = w.kycProvider.delivery({ eventId: 'evt_null_scr', providerRef: ref, status: 'APPROVED', level: 'L1', country: ALLOWED, ageVerified: true, occurredAt: w.clock.now() }, { timestampSeconds: Math.floor(w.clock.now() / 1000) });
    await nullScreening.kyc.handleWebhook(d.rawBody, d.headers, null);
    assert.equal(nullScreening.screening.get(userId), null);
    const g = nullScreening.gate.evaluate(userId, SPOT);
    assert.ok(!g.allowed && g.reasons.includes('SANCTIONS_NOT_SCREENED'));
  });

  it('a potential match opens a review case and refuses; the user is not told why (public reasons)', async () => {
    const w = makeWorld();
    const userId = addUser(w.db, w.clock);
    await w.c.kyc.start(userId, 'L1', null);
    w.screeningProvider.results.set(w.kycProvider.refOf(userId), 'POTENTIAL_MATCH');
    await deliver(w, userId, { status: 'APPROVED', level: 'L1', country: ALLOWED, ageVerified: true });
    assert.equal(w.c.screening.get(userId)?.status, 'POTENTIAL_MATCH');
    const open = w.c.cases.queue({ status: 'OPEN', kind: 'SANCTIONS_REVIEW', limit: 10, before: null }).items;
    assert.equal(open.length, 1);
    assert.equal(open[0]?.userId, userId);
    const d = w.c.gate.evaluate(userId, SPOT);
    assert.ok(!d.allowed && d.reasons.includes('SANCTIONS_REVIEW_PENDING') && d.reasons.includes('COMPLIANCE_CASE_OPEN'));
    assert.ok(!toPublicReasons(d.allowed ? [] : d.reasons).some((r) => /SANCTION|CASE/.test(r)));
  });

  it('a provider failure is audited and leaves the user unscreened; a provider CLEAR never overrides a match', async () => {
    const w = makeWorld();
    const userId = await readyUser(w);
    w.db.run("UPDATE compliance_screening SET status = 'MATCH' WHERE user_id = ?", userId);
    assert.equal(await w.c.screening.screenUser(userId, 'PERIODIC'), 'CLEAR');
    assert.equal(w.c.screening.get(userId)?.status, 'MATCH', 'still a match');
    w.screeningProvider.failWith = new Error('down');
    assert.equal(await w.c.screening.screenUser(userId, 'PERIODIC'), 'NOT_SCREENED');
    assert.ok(w.audit.recent({ limit: 50, event: 'compliance.screening' }).some((e) => e.details.result === 'ERROR'));
  });

  it('the periodic job re-screens approved users whose screening is older than the interval', async () => {
    const w = makeWorld();
    const userId = await readyUser(w);
    const calls = w.screeningProvider.calls.length;
    assert.equal(await w.c.screening.rescreenDue(), 0, 'not due yet');
    w.clock.advance(25 * HOUR);
    const summary = await w.c.runPeriodic();
    assert.equal(summary.screened, 1);
    assert.equal(w.screeningProvider.calls.length, calls + 1);
    assert.equal(w.c.screening.get(userId)?.screenedAt, w.clock.now());
  });
});

describe('Cases: manual review', () => {
  async function withCase() {
    const w = makeWorld();
    const userId = addUser(w.db, w.clock);
    await w.c.kyc.start(userId, 'L1', null);
    w.screeningProvider.results.set(w.kycProvider.refOf(userId), 'POTENTIAL_MATCH');
    await deliver(w, userId, { status: 'APPROVED', level: 'L1', country: ALLOWED, ageVerified: true });
    w.c.consents.accept(userId, w.c.consents.list(userId).filter((d) => d.key !== 'derivatives_risk').map((d) => ({ key: d.key, version: d.version })), null);
    const id = w.c.cases.queue({ status: 'OPEN', kind: null, limit: 1, before: null }).items[0]?.id ?? '';
    return { w, userId, id };
  }

  it('approve clears the screening and lets the user through; the decision is logged and audited', async () => {
    const { w, userId, id } = await withCase();
    const staff = addUser(w.db, w.clock);
    const done = w.c.cases.decide(staff, id, 'approve', 'FALSE_POSITIVE', '192.0.2.1');
    assert.equal(done.status, 'CLEARED');
    assert.equal(done.decidedBy, staff);
    assert.equal(done.decisionReasonCode, 'FALSE_POSITIVE');
    assert.equal(w.c.screening.get(userId)?.status, 'CLEAR');
    assert.deepEqual(reasonsOf(w, userId, SPOT), []);
    assert.ok(decisions(w, userId, 'CASE_DECIDED').some((d) => d.outcome === 'CLEARED' && d.actor === staff));
    const entry = w.audit.recent({ limit: 20, event: 'compliance.case_decided' })[0];
    assert.equal(entry?.userId, staff);
    assert.equal(entry?.details.decision, 'approve');
    assert.equal(entry?.details.caseId, id);
    assert.ok(entry?.ipHash);
  });

  it('reject confirms the match and restricts the account', async () => {
    const { w, userId, id } = await withCase();
    w.c.cases.decide(addUser(w.db, w.clock), id, 'reject', 'CONFIRMED_SANCTIONS_MATCH', null);
    assert.equal(w.c.screening.get(userId)?.status, 'MATCH');
    assert.ok(w.c.profiles.isRestricted(userId));
    const reasons = reasonsOf(w, userId, SPOT);
    assert.ok(reasons.includes('ACCOUNT_RESTRICTED') && reasons.includes('SANCTIONS_MATCH'));
  });

  it('nobody decides a case about their own account; a decided case can not be decided again', async () => {
    const { w, userId, id } = await withCase();
    await expectCode(async () => w.c.cases.decide(userId, id, 'approve', 'FALSE_POSITIVE', null), 'FORBIDDEN', 403);
    assert.equal(w.c.cases.get(id)?.status, 'OPEN');
    const staff = addUser(w.db, w.clock);
    w.c.cases.decide(staff, id, 'approve', 'FALSE_POSITIVE', null);
    await expectCode(async () => w.c.cases.decide(staff, id, 'reject', 'POLICY_VIOLATION', null), 'INVALID_REQUEST', 409);
    await expectCode(async () => w.c.cases.decide(staff, 'cas_doesnotexist1', 'approve', 'OTHER', null), 'NOT_FOUND', 404);
  });

  it('a manual case blocks until approved, approval lifts a restriction; one open case per user and kind', async () => {
    const w = makeWorld();
    const userId = await readyUser(w);
    const first = w.c.cases.open(userId, 'MANUAL_REVIEW', ['SUSPICIOUS_ACTIVITY'], 'staff1');
    const again = w.c.cases.open(userId, 'MANUAL_REVIEW', ['SUSPICIOUS_ACTIVITY'], 'staff1');
    assert.equal(again.id, first.id);
    assert.equal(again.created, false);
    assert.ok(reasonsOf(w, userId, SPOT).includes('COMPLIANCE_CASE_OPEN'));
    const staff = addUser(w.db, w.clock);
    w.c.profiles.restrict(userId, 'POLICY_VIOLATION', staff);
    w.c.cases.decide(staff, first.id, 'approve', 'VERIFIED_BY_OTHER_MEANS', null);
    assert.equal(w.c.profiles.isRestricted(userId), false);
    assert.deepEqual(reasonsOf(w, userId, SPOT), []);
  });

  it('the queue is newest first, filterable and paged', async () => {
    const w = makeWorld();
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) ids.push(w.c.cases.open(addUser(w.db, w.clock), i % 2 === 0 ? 'MANUAL_REVIEW' : 'MONITORING_ALERT', ['OTHER'], 'staff1').id);
    const page1 = w.c.cases.queue({ status: 'OPEN', kind: null, limit: 2, before: null });
    assert.deepEqual(page1.items.map((c) => c.id), [ids[4], ids[3]]);
    assert.ok(page1.nextCursor !== null);
    const page2 = w.c.cases.queue({ status: 'OPEN', kind: null, limit: 10, before: page1.nextCursor });
    assert.deepEqual(page2.items.map((c) => c.id), [ids[2], ids[1], ids[0]]);
    assert.equal(w.c.cases.queue({ status: 'OPEN', kind: 'MONITORING_ALERT', limit: 10, before: null }).items.length, 2);
    assert.equal(w.c.cases.queue({ status: 'CLEARED', kind: null, limit: 10, before: null }).items.length, 0);
  });
});

describe('Transaction monitoring hook', () => {
  const intent = (userId: string, notional: string) => ({ userId, action: SPOT as 'live.trade_spot', symbol: 'BTCUSDT', notionalQuote: notional });

  it('refuses everything while no limits are configured', () => {
    const w = makeWorld(liveConfig({ monitor: { maxOrderNotional: Decimal.ZERO, maxDailyNotional: Decimal.ZERO, maxOrdersPerHour: 0 } }));
    const d = w.c.monitor.assessOrder(intent(addUser(w.db, w.clock), '1'));
    assert.deepEqual(d, { allowed: false, reasons: ['MONITORING_NOT_CONFIGURED'], caseOpened: false });
  });

  it('per-order limit: refused without a case; invalid amounts are refused', () => {
    const w = makeWorld();
    const userId = addUser(w.db, w.clock);
    assert.deepEqual(w.c.monitor.assessOrder(intent(userId, '1000.01')), { allowed: false, reasons: ['ORDER_NOTIONAL_EXCEEDED'], caseOpened: false });
    assert.equal(w.c.monitor.assessOrder(intent(userId, '1000')).allowed, true);
    for (const bad of ['0', '-5', 'abc', '1e3', '']) assert.deepEqual(w.c.monitor.assessOrder(intent(userId, bad)), { allowed: false, reasons: ['INVALID_INTENT'], caseOpened: false }, bad);
    assert.equal(w.c.cases.hasOpen(userId), false);
  });

  it('daily total: refuses, opens a review case, and the open case then blocks further orders', () => {
    const w = makeWorld();
    const userId = addUser(w.db, w.clock);
    assert.equal(w.c.monitor.assessOrder(intent(userId, '1000')).allowed, true);
    assert.equal(w.c.monitor.assessOrder(intent(userId, '1000')).allowed, true);
    const over = w.c.monitor.assessOrder(intent(userId, '600'));
    assert.deepEqual(over, { allowed: false, reasons: ['DAILY_NOTIONAL_EXCEEDED'], caseOpened: true });
    assert.equal(w.c.cases.queue({ status: 'OPEN', kind: 'MONITORING_ALERT', limit: 5, before: null }).items.length, 1);
    assert.deepEqual(w.c.monitor.assessOrder(intent(userId, '1')), { allowed: false, reasons: ['COMPLIANCE_CASE_OPEN'], caseOpened: false });
    assert.ok(w.audit.recent({ limit: 20, event: 'compliance.monitor_denied' }).length >= 2);
  });

  it('velocity: more than the hourly rate is refused; the window rolls', () => {
    const w = makeWorld(liveConfig({ monitor: { maxOrderNotional: Decimal.parse('100'), maxDailyNotional: Decimal.parse('100000'), maxOrdersPerHour: 3 } }));
    const userId = addUser(w.db, w.clock);
    for (let i = 0; i < 3; i += 1) assert.equal(w.c.monitor.assessOrder(intent(userId, '10')).allowed, true);
    const fourth = w.c.monitor.assessOrder(intent(userId, '10'));
    assert.deepEqual(fourth, { allowed: false, reasons: ['VELOCITY_EXCEEDED'], caseOpened: true });
    w.db.run("UPDATE compliance_cases SET status = 'CLEARED' WHERE user_id = ?", userId);
    w.clock.advance(HOUR + 1);
    assert.equal(w.c.monitor.assessOrder(intent(userId, '10')).allowed, true, 'an hour later the rate window is free again');
  });

  it('limits are per user', () => {
    const w = makeWorld();
    const a = addUser(w.db, w.clock);
    const b = addUser(w.db, w.clock);
    assert.equal(w.c.monitor.assessOrder(intent(a, '1000')).allowed, true);
    assert.equal(w.c.monitor.assessOrder(intent(a, '1000')).allowed, true);
    assert.equal(w.c.monitor.assessOrder(intent(b, '1000')).allowed, true);
  });
});

describe('Consent and disclosures', () => {
  it('lists the four documents with versions; acceptance stores version, time and only a hash of the IP', () => {
    const w = makeWorld();
    const userId = addUser(w.db, w.clock);
    const before = w.c.consents.list(userId);
    assert.deepEqual(before.map((d) => d.key), ['terms', 'privacy', 'risk_disclosure', 'derivatives_risk']);
    assert.ok(before.every((d) => !d.accepted && !d.outdated && d.legalReviewed === false));
    const after = w.c.consents.accept(userId, [{ key: 'terms', version: 'draft-1' }], '198.51.100.77');
    assert.equal(after.find((d) => d.key === 'terms')?.accepted, true);
    assert.equal(after.find((d) => d.key === 'terms')?.acceptedAt, w.clock.now());
    const row = w.db.get<{ ip_hash: string; version: string; accepted_at: number }>('SELECT * FROM compliance_consents WHERE user_id = ?', userId);
    assert.equal(row?.version, 'draft-1');
    assert.match(row?.ip_hash ?? '', /^[0-9a-f]{32}$/);
    assert.ok(!JSON.stringify(w.db.all('SELECT * FROM compliance_consents')).includes('198.51.100.77'));
  });

  it('only the current version of a known document can be accepted; acceptance is idempotent', () => {
    const w = makeWorld();
    const userId = addUser(w.db, w.clock);
    assert.throws(() => w.c.consents.accept(userId, [{ key: 'terms', version: 'draft-0' }], null), (e: AppError) => e.httpStatus === 409 && e.details?.reason === 'VERSION_MISMATCH' && e.details.currentVersion === 'draft-1');
    assert.throws(() => w.c.consents.accept(userId, [{ key: 'nonsense', version: 'draft-1' }], null), (e: AppError) => e.httpStatus === 400);
    assert.equal(w.db.all('SELECT * FROM compliance_consents').length, 0, 'a refused batch records nothing');
    assert.throws(() => w.c.consents.accept(userId, [{ key: 'terms', version: 'draft-1' }, { key: 'privacy', version: 'old' }], null));
    assert.equal(w.db.all('SELECT * FROM compliance_consents').length, 0);
    w.c.consents.accept(userId, [{ key: 'terms', version: 'draft-1' }], null);
    w.c.consents.accept(userId, [{ key: 'terms', version: 'draft-1' }], null);
    assert.equal(w.db.all('SELECT * FROM compliance_consents').length, 1);
    assert.equal(decisions(w, userId, 'CONSENT_ACCEPTED').length, 1);
  });

  it('a new version needs a new acceptance and shows as outdated; the old acceptance is kept as history', () => {
    const w = makeWorld();
    const userId = addUser(w.db, w.clock);
    w.c.consents.accept(userId, [{ key: 'risk_disclosure', version: 'draft-1' }], null);
    const w2 = w.rebuild({ documents: DEFAULT_CONSENT_DOCUMENTS.map((d) => (d.key === 'risk_disclosure' ? { ...d, version: 'draft-2' } : d)) });
    const status = w2.consents.list(userId).find((d) => d.key === 'risk_disclosure');
    assert.equal(status?.accepted, false);
    assert.equal(status?.outdated, true);
    w2.consents.accept(userId, [{ key: 'risk_disclosure', version: 'draft-2' }], null);
    assert.equal(w2.consents.list(userId).find((d) => d.key === 'risk_disclosure')?.accepted, true);
    assert.equal(w.db.all('SELECT * FROM compliance_consents WHERE user_id = ?', userId).length, 2);
  });
});

describe('Privacy: export and erasure with retention holds', () => {
  it('exports only the requesting user\'s records and never names staff or provider internals', async () => {
    const w = makeWorld();
    const a = await readyUser(w);
    const b = await readyUser(w, { country: DENIED });
    const staff = addUser(w.db, w.clock);
    const c = w.c.cases.open(a, 'MANUAL_REVIEW', ['OTHER'], staff);
    w.c.cases.decide(addUser(w.db, w.clock), c.id, 'approve', 'OTHER', null);
    const mine = w.c.privacy.exportData(a);
    const text = JSON.stringify(mine);
    assert.ok(!text.includes(b), 'no other user id');
    assert.ok(!text.includes(staff));
    assert.ok(!text.includes('kyc_test_'), 'the provider reference stays internal');
    assert.equal((mine.kyc as { status: string }).status, 'APPROVED');
    assert.equal((mine.consents as unknown[]).length, 3);
    assert.ok((mine.decisions as Array<{ by: string }>).every((d) => ['system', 'provider', 'user', 'staff'].includes(d.by)));
    assert.equal((w.c.privacy.exportData(addUser(w.db, w.clock)) as { kyc: unknown }).kyc, null);
  });

  it('erasure keeps what is inside its retention period, deletes what is past it, and never mixes users', async () => {
    const w = makeWorld(liveConfig({ retentionDays: { kyc: 10, aml: 20, consent: 30, monitoring: 5 } }));
    const a = await readyUser(w);
    const b = await readyUser(w);
    w.c.monitor.assessOrder({ userId: a, action: SPOT, symbol: 'BTCUSDT', notionalQuote: '10' });
    const early = w.c.privacy.requestErasure(a);
    assert.deepEqual(early.erased, {}, 'nothing is past its period yet');
    assert.deepEqual(early.holds, ['RETENTION_PERIOD']);
    assert.ok(early.retained.compliance_kyc !== undefined && early.retained.compliance_consents !== undefined);
    w.clock.advance(11 * DAY);
    const mid = w.c.privacy.requestErasure(a);
    assert.ok((mid.erased.compliance_kyc ?? 0) === 1 && (mid.erased.compliance_monitor_events ?? 0) === 1, 'KYC (10 d) and monitoring (5 d) are gone');
    assert.ok(mid.retained.compliance_consents !== undefined, 'consents (30 d) are held');
    assert.equal(w.c.kyc.get(a), null);
    assert.ok(w.c.kyc.get(b) !== null, 'the other user is untouched');
    w.clock.advance(40 * DAY);
    w.c.privacy.purgeExpired();
    for (const t of ['compliance_kyc', 'compliance_screening', 'compliance_consents', 'compliance_cases', 'compliance_decisions', 'compliance_monitor_events', 'compliance_profiles']) {
      assert.equal(w.db.all(`SELECT * FROM ${t} WHERE user_id = ?`, a).length, 0, `${t} is empty for the erased user once all periods ended`);
    }
  });

  it('an open case holds every record regardless of the retention period', async () => {
    const w = makeWorld(liveConfig({ retentionDays: { kyc: 1, aml: 1, consent: 1, monitoring: 1 } }));
    const a = await readyUser(w);
    w.c.cases.open(a, 'MANUAL_REVIEW', ['SUSPICIOUS_ACTIVITY'], 'staff1');
    w.clock.advance(5 * DAY);
    const report = w.c.privacy.requestErasure(a);
    assert.deepEqual(report.erased, {});
    assert.deepEqual(report.holds, ['OPEN_CASE']);
    assert.ok(w.c.kyc.get(a) !== null);
  });

  it('account deletion starts the erasure: the records outlive the account for their retention period and are then purged', async () => {
    const w = makeWorld(liveConfig({ retentionDays: { kyc: 10, aml: 10, consent: 10, monitoring: 10 } }));
    const a = await readyUser(w);
    w.db.run('DELETE FROM users WHERE id = ?', a);
    w.c.onAccountDeleted(a);
    assert.ok(w.c.kyc.get(a) !== null, 'kept: retention');
    assert.equal(w.c.gate.evaluate(a, SPOT).allowed, false);
    w.clock.advance(11 * DAY);
    const summary = await w.c.runPeriodic();
    assert.ok(summary.expired >= 0);
    assert.equal(w.c.kyc.get(a), null);
    assert.equal(w.db.all('SELECT * FROM compliance_decisions WHERE user_id = ?', a).length, 0);
    assert.equal(w.db.all('SELECT * FROM compliance_profiles WHERE user_id = ?', a).length, 0);
  });

  it('old webhook ids are dropped by the purge, recent ones are kept (replay protection stays)', async () => {
    const w = makeWorld();
    const a = await readyUser(w);
    assert.ok(w.db.all('SELECT * FROM compliance_webhook_events').length >= 1);
    w.c.privacy.purgeExpired();
    assert.ok(w.db.all('SELECT * FROM compliance_webhook_events').length >= 1);
    w.clock.advance(8 * DAY);
    w.c.privacy.purgeExpired();
    assert.equal(w.db.all('SELECT * FROM compliance_webhook_events').length, 0);
    assert.ok(a);
  });
});

describe('Audit trail', () => {
  it('every kind of compliance decision leaves an audit entry', async () => {
    const w = makeWorld();
    const userId = addUser(w.db, w.clock);
    await w.c.kyc.start(userId, 'L1', '192.0.2.10');
    w.screeningProvider.results.set(w.kycProvider.refOf(userId), 'POTENTIAL_MATCH');
    await deliver(w, userId, { status: 'APPROVED', level: 'L1', country: ALLOWED, ageVerified: true });
    w.c.consents.accept(userId, [{ key: 'terms', version: 'draft-1' }], '192.0.2.10');
    w.c.gate.evaluate(userId, SPOT, { ip: '192.0.2.10' });
    const caseId = w.c.cases.queue({ status: 'OPEN', kind: null, limit: 1, before: null }).items[0]?.id ?? '';
    w.c.cases.decide(addUser(w.db, w.clock), caseId, 'approve', 'FALSE_POSITIVE', '192.0.2.99');
    w.c.monitor.assessOrder({ userId, action: SPOT, symbol: 'BTCUSDT', notionalQuote: '5000' });
    w.c.privacy.requestErasure(userId);
    await assert.rejects(w.c.kyc.handleWebhook('{}', {}, '192.0.2.50'));
    const events = new Set(auditEvents(w));
    for (const event of ['compliance.kyc_started', 'compliance.kyc_status', 'compliance.screening', 'compliance.case_opened', 'compliance.case_decided', 'compliance.consent_accepted', 'compliance.gate_decision', 'compliance.monitor_denied', 'compliance.erasure', 'compliance.webhook_rejected']) {
      assert.ok(events.has(event), event);
    }
    const gate = w.audit.recent({ limit: 100, event: 'compliance.gate_decision' })[0];
    assert.equal(gate?.userId, userId);
    assert.equal(gate?.details.action, SPOT);
    assert.equal(gate?.details.allowed, false);
    assert.ok(String(gate?.details.reasons).includes('SANCTIONS_REVIEW_PENDING'));
    const started = w.audit.recent({ limit: 100, event: 'compliance.kyc_started' })[0];
    assert.ok(started?.ipHash && !JSON.stringify(started).includes('192.0.2.10'), 'IPs only as hashes');
    // the durable decision log has the same story and outlives the 90-day audit retention
    assert.deepEqual([...new Set(decisions(w, userId).map((d) => d.kind))].sort(), ['CASE_DECIDED', 'CASE_OPENED', 'CONSENT_ACCEPTED', 'ERASURE', 'KYC_STARTED', 'KYC_STATUS', 'SCREENING'].sort());
  });

  it('the audit trail never carries personal data from the webhook', async () => {
    const w = makeWorld();
    const userId = addUser(w.db, w.clock);
    await w.c.kyc.start(userId, 'L1', null);
    await deliver(w, userId, { status: 'REJECTED', reasonCodes: ['DOCUMENT_UNREADABLE', 'Jane Doe born 1990-01-01'] });
    const dump = JSON.stringify(w.audit.recent({ limit: 500 }));
    assert.ok(!dump.includes('Jane') && !dump.includes('1990'));
  });
});
