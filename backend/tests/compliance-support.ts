/** Helpers for the compliance tests: a small world (database, clock, audit, compliance bundle) without HTTP. */
import { ManualClock } from '../src/common/clock.ts';
import { Decimal } from '../src/common/decimal.ts';
import type { ComplianceBundle } from '../src/compliance/compliance-service.ts';
import { createCompliance } from '../src/compliance/compliance-service.ts';
import type { ComplianceConfig } from '../src/compliance/config.ts';
import { defaultComplianceConfig } from '../src/compliance/config.ts';
import type { ConsentDocument } from '../src/compliance/consent.ts';
import { DEFAULT_CONSENT_DOCUMENTS } from '../src/compliance/consent.ts';
import type { ComplianceProviders } from '../src/compliance/compliance-service.ts';
import type { Database } from '../src/db/database.ts';
import { openDatabase } from '../src/db/database.ts';
import { AuditLog } from '../src/security/audit-log.ts';
import { ServerSecrets } from '../src/security/server-secrets.ts';
import type { TestWebhookPayload } from './compliance-test-providers.ts';
import { InMemoryTestGeoIpProvider, InMemoryTestKycProvider, InMemoryTestScreeningProvider } from './compliance-test-providers.ts';

export const ALLOWED = 'AA';
export const DENIED = 'BB';
export const OTHER = 'CC';

export function liveConfig(overrides: Partial<ComplianceConfig> = {}): ComplianceConfig {
  return {
    ...defaultComplianceConfig(),
    liveEnabled: true,
    allowedCountries: [ALLOWED],
    deniedCountries: [DENIED],
    monitor: { maxOrderNotional: Decimal.parse('1000'), maxDailyNotional: Decimal.parse('2500'), maxOrdersPerHour: 3 },
    ...overrides,
  };
}

export interface World {
  readonly db: Database;
  readonly clock: ManualClock;
  readonly audit: AuditLog;
  readonly secrets: ServerSecrets;
  readonly kycProvider: InMemoryTestKycProvider;
  readonly screeningProvider: InMemoryTestScreeningProvider;
  readonly geoProvider: InMemoryTestGeoIpProvider;
  readonly c: ComplianceBundle;
  /** A second bundle over the same database, with other documents (to test version changes). */
  rebuild(options: { documents?: readonly ConsentDocument[]; config?: ComplianceConfig; providers?: ComplianceProviders }): ComplianceBundle;
}

export function makeWorld(config: ComplianceConfig = liveConfig(), documents: readonly ConsentDocument[] = DEFAULT_CONSENT_DOCUMENTS): World {
  const db = openDatabase(':memory:');
  const clock = new ManualClock();
  const secrets = new ServerSecrets(db, 'test-server-secret-for-compliance-tests');
  const audit = new AuditLog({ db, clock, secrets });
  const kycProvider = new InMemoryTestKycProvider();
  const screeningProvider = new InMemoryTestScreeningProvider();
  const geoProvider = new InMemoryTestGeoIpProvider();
  let n = 0;
  const base = { db, clock, audit: (event: Parameters<AuditLog['record']>[0], context: Parameters<AuditLog['record']>[1]) => audit.record(event, context), newId: () => `id${(n += 1).toString().padStart(6, '0')}x`, ipHash: (ip: string) => secrets.ipHash(ip) };
  const providers: ComplianceProviders = { kyc: kycProvider, screening: screeningProvider, geoIp: geoProvider };
  const c = createCompliance({ ...base, config, providers, documents });
  return {
    db,
    clock,
    audit,
    secrets,
    kycProvider,
    screeningProvider,
    geoProvider,
    c,
    rebuild: (o) => createCompliance({ ...base, config: o.config ?? config, providers: o.providers ?? providers, documents: o.documents ?? documents }),
  };
}

let userSeq = 0;
export function addUser(db: Database, clock: ManualClock): string {
  userSeq += 1;
  const id = `usr_test${userSeq.toString().padStart(6, '0')}`;
  db.run('INSERT INTO users (id, email, display_name, password_hash, created_at, updated_at, password_changed_at) VALUES (?, ?, ?, ?, ?, ?, ?)', id, `${id}@example.com`, 'T', 'x', clock.now(), clock.now(), clock.now());
  return id;
}

let eventSeq = 0;
/** Delivers a correctly signed webhook for the user's latest session through the service (as the HTTP route does). */
export async function deliver(w: World, userId: string, payload: Omit<TestWebhookPayload, 'eventId' | 'providerRef'> & { eventId?: string; providerRef?: string }, options: { timestampSeconds?: number } = {}) {
  eventSeq += 1;
  const full: TestWebhookPayload = { eventId: `evt_${eventSeq}_${w.clock.now()}`, providerRef: w.kycProvider.refOf(userId), occurredAt: w.clock.now(), ...payload };
  const d = w.kycProvider.delivery(full, { timestampSeconds: options.timestampSeconds ?? Math.floor(w.clock.now() / 1000) });
  return { payload: full, delivery: d, result: await w.c.kyc.handleWebhook(d.rawBody, d.headers, '203.0.113.5') };
}

/** KYC approved + screened + consents accepted: a user the gate lets through (for L1 actions; derivatives need `level: 'L2'`). */
export async function readyUser(w: World, options: { level?: 'L1' | 'L2'; country?: string } = {}): Promise<string> {
  const userId = addUser(w.db, w.clock);
  const level = options.level ?? 'L1';
  await w.c.kyc.start(userId, level, null);
  await deliver(w, userId, { status: 'APPROVED', level, country: options.country ?? ALLOWED, ageVerified: true });
  w.c.consents.accept(userId, w.c.consents.list(userId).filter((d) => level === 'L2' || d.key !== 'derivatives_risk').map((d) => ({ key: d.key, version: d.version })), '198.51.100.9');
  return userId;
}

export function reasonsOf(w: World, userId: string, action: 'live.link_account' | 'live.trade_spot' | 'live.trade_derivatives', ip?: string): readonly string[] {
  const d = w.c.gate.evaluate(userId, action, ip === undefined ? {} : { ip });
  return d.allowed ? [] : d.reasons;
}
