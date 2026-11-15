import { CaseService } from './cases.ts';
import type { CaseRecord } from './cases.ts';
import type { ComplianceConfig } from './config.ts';
import { ConsentService } from './consent.ts';
import type { ConsentDocument } from './consent.ts';
import type { ComplianceAction, ComplianceGate, DenyReason } from './gate.ts';
import { COMPLIANCE_ACTIONS, DenyAllGate } from './gate.ts';
import { KycService } from './kyc-service.ts';
import { DenyAllMonitor, RuleBasedTransactionMonitor } from './monitoring.ts';
import type { TransactionMonitor } from './monitoring.ts';
import { PrivacyService } from './privacy.ts';
import { ProfileStore } from './profile.ts';
import type { GeoIpProvider, KycProvider, SanctionsScreeningProvider } from './providers.ts';
import { NullGeoIpProvider, NullKycProvider, NullScreeningProvider } from './providers.ts';
import { ScreeningService } from './screening-service.ts';
import type { ComplianceDeps } from './shared.ts';
import { StandardComplianceGate } from './standard-gate.ts';

export interface ComplianceProviders {
  readonly kyc: KycProvider;
  readonly screening: SanctionsScreeningProvider;
  readonly geoIp: GeoIpProvider;
}

/** The only providers the production wiring knows: the Null ones. */
export function defaultProviders(): ComplianceProviders {
  return { kyc: new NullKycProvider(), screening: new NullScreeningProvider(), geoIp: new NullGeoIpProvider() };
}

export interface ComplianceBundle {
  readonly config: ComplianceConfig;
  /** The port for live-trading code. */
  readonly gate: ComplianceGate;
  readonly monitor: TransactionMonitor;
  readonly kyc: KycService;
  readonly screening: ScreeningService;
  readonly cases: CaseService;
  readonly consents: ConsentService;
  readonly privacy: PrivacyService;
  readonly profiles: ProfileStore;
  readonly standardGate: StandardComplianceGate;
  readonly providers: ComplianceProviders;
  /** What is still missing for this user, per action (no master switch), for the status screen. */
  readiness(userId: string, ip: string | null): Record<ComplianceAction, DenyReason[]>;
  /** The periodic job: KYC expiry, re-screening, retention purge. Safe to call at any time; never throws. */
  runPeriodic(): Promise<{ expired: number; screened: number }>;
  /** Hook for account deletion: starts the erasure with retention holds (the rows survive the account). */
  onAccountDeleted(userId: string): void;
  userExists(userId: string): boolean;
  caseView(id: string): { case: CaseRecord; subject: Record<string, unknown> } | null;
}

export interface CreateComplianceOptions extends ComplianceDeps {
  readonly providers?: ComplianceProviders;
  readonly documents?: readonly ConsentDocument[];
}

export function createCompliance(options: CreateComplianceOptions): ComplianceBundle {
  const providers = options.providers ?? defaultProviders();
  const deps: ComplianceDeps = { db: options.db, clock: options.clock, audit: options.audit, config: options.config, newId: options.newId, ipHash: options.ipHash };
  const profiles = new ProfileStore(deps);
  const cases = new CaseService(deps, profiles);
  const kyc = new KycService(deps, providers.kyc);
  const screening = new ScreeningService(deps, providers.screening, kyc, cases);
  kyc.setOnApproved(async (userId) => {
    await screening.screenUser(userId, 'APPROVAL');
  });
  const consents = new ConsentService(deps, options.documents);
  const privacy = new PrivacyService(deps, { kyc, screening, cases, profiles });
  const monitor = new RuleBasedTransactionMonitor(deps, cases);
  const standardGate = new StandardComplianceGate({ db: deps.db, clock: deps.clock, config: deps.config, audit: deps.audit, kyc, screening, cases, consents, profiles, monitor, geoIp: providers.geoIp });
  const gate: ComplianceGate = standardGate;

  return {
    config: options.config,
    gate,
    monitor,
    kyc,
    screening,
    cases,
    consents,
    privacy,
    profiles,
    standardGate,
    providers,
    readiness(userId, ip) {
      const out = {} as Record<ComplianceAction, DenyReason[]>;
      for (const action of COMPLIANCE_ACTIONS) out[action] = standardGate.readiness(userId, action, ip);
      return out;
    },
    async runPeriodic() {
      let expired = 0;
      let screened = 0;
      try {
        expired = kyc.expireDue();
        screened = await screening.rescreenDue();
        privacy.purgeExpired();
      } catch {
        // Housekeeping must never take the process down; the next run tries again.
      }
      return { expired, screened };
    },
    onAccountDeleted(userId) {
      privacy.requestErasure(userId);
    },
    userExists(userId) {
      return options.db.get('SELECT 1 AS x FROM users WHERE id = ?', userId) !== undefined;
    },
    caseView(id) {
      const found = cases.get(id);
      if (found === null) return null;
      const k = kyc.get(found.userId);
      const s = screening.get(found.userId);
      const profile = profiles.get(found.userId);
      const decisions = options.db
        .all<{ at: number; kind: string; outcome: string; actor: string; reason_codes: string }>('SELECT at, kind, outcome, actor, reason_codes FROM compliance_decisions WHERE user_id = ? ORDER BY seq DESC LIMIT 50', found.userId)
        .map((d) => ({ at: d.at, kind: d.kind, outcome: d.outcome, actor: d.actor, reasonCodes: JSON.parse(d.reason_codes) as string[] }));
      return {
        case: found,
        subject: {
          userId: found.userId,
          kyc: k === null ? { status: 'NOT_STARTED' } : { status: k.status, level: k.level, country: k.country, ageVerified: k.ageVerified, reasonCodes: k.reasonCodes, decidedAt: k.decidedAt, expiresAt: k.expiresAt, provider: k.provider },
          screening: s === null ? { status: 'NOT_SCREENED' } : { status: s.status, screenedAt: s.screenedAt, provider: s.provider, listsVersion: s.listsVersion },
          restricted: profile?.restrictedAt != null,
          otherCases: cases.forUser(found.userId).filter((c) => c.id !== found.id).map((c) => ({ id: c.id, kind: c.kind, status: c.status })),
          decisions,
        },
      };
    },
  };
}

/** Used when no compliance wiring exists: denies every live action and every order. */
export const DENY_EVERYTHING: { readonly gate: ComplianceGate; readonly monitor: TransactionMonitor } = { gate: new DenyAllGate(), monitor: new DenyAllMonitor() };
