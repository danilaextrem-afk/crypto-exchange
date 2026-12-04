import type { Clock } from '../common/clock.ts';
import type { Database } from '../db/database.ts';
import type { AuditFn } from './shared.ts';
import { joinCodes } from './shared.ts';
import type { ComplianceConfig } from './config.ts';
import type { CaseService } from './cases.ts';
import type { ConsentService } from './consent.ts';
import type { ComplianceAction, ComplianceGate, DenyReason, GateContext, GateDecision } from './gate.ts';
import { deny } from './gate.ts';
import type { KycService } from './kyc-service.ts';
import { LEVEL_RANK } from './kyc-service.ts';
import type { RuleBasedTransactionMonitor } from './monitoring.ts';
import type { GeoIpProvider, KycLevel } from './providers.ts';
import type { ProfileStore } from './profile.ts';
import type { ScreeningService } from './screening-service.ts';

export const REQUIRED_LEVEL: Readonly<Record<ComplianceAction, KycLevel>> = {
  'live.link_account': 'L1',
  'live.trade_spot': 'L1',
  'live.trade_derivatives': 'L2',
};

export interface StandardGateParts {
  readonly db: Database;
  readonly clock: Clock;
  readonly config: ComplianceConfig;
  readonly audit: AuditFn;
  readonly kyc: KycService;
  readonly screening: ScreeningService;
  readonly cases: CaseService;
  readonly consents: ConsentService;
  readonly profiles: ProfileStore;
  readonly monitor: RuleBasedTransactionMonitor;
  readonly geoIp: GeoIpProvider;
}

/**
 * Default-deny: an action is allowed only when EVERY check passes, and every failing check is
 * reported. The checks, in order: master switch, account state, restriction, identity (status, level,
 * expiry), age (from KYC), jurisdiction (allow-list from the KYC country, deny-list always wins),
 * GeoIP (deny signal only), sanctions screening (present, clear, fresh), open cases, consents,
 * monitoring limits configured. The decision never uses a self-declared age or country.
 */
export class StandardComplianceGate implements ComplianceGate {
  private readonly p: StandardGateParts;

  constructor(parts: StandardGateParts) {
    this.p = parts;
  }

  evaluate(userId: string, action: ComplianceAction, context: GateContext = {}): GateDecision {
    const now = this.p.clock.now();
    let decision: GateDecision;
    try {
      const reasons = this.readiness(userId, action, context.ip ?? null);
      if (!this.p.config.liveEnabled) reasons.unshift('LIVE_TRADING_DISABLED');
      decision = reasons.length === 0 ? { allowed: true, action, evaluatedAt: now } : deny(action, reasons, now);
    } catch {
      decision = deny(action, ['GATE_ERROR'], now);
    }
    try {
      this.p.audit('compliance.gate_decision', { userId, ip: context.ip ?? null, details: { action, allowed: decision.allowed, reasons: decision.allowed ? '' : joinCodes(decision.reasons) } });
    } catch {
      // A failing audit write must not turn a refusal into an allowance, nor the reverse.
    }
    return decision;
  }

  /** Every check except the master switch: what is still missing for this user and action. */
  readiness(userId: string, action: ComplianceAction, ip: string | null): DenyReason[] {
    const { db, clock, config, kyc, screening, cases, consents, profiles, geoIp, monitor } = this.p;
    const reasons: DenyReason[] = [];
    const user = db.get<{ suspended_at: number | null }>('SELECT suspended_at FROM users WHERE id = ?', userId);
    if (user === undefined) return ['USER_NOT_FOUND'];
    if (user.suspended_at !== null) reasons.push('ACCOUNT_SUSPENDED');
    if (profiles.isRestricted(userId)) reasons.push('ACCOUNT_RESTRICTED');

    const record = kyc.get(userId);
    const status = record?.status ?? 'NOT_STARTED';
    if (status === 'NOT_STARTED') reasons.push('KYC_NOT_STARTED');
    else if (status === 'PENDING') reasons.push('KYC_PENDING');
    else if (status === 'REJECTED') reasons.push('KYC_REJECTED');
    else if (status === 'EXPIRED') reasons.push('KYC_EXPIRED');
    else if (record?.level == null || LEVEL_RANK[record.level] < LEVEL_RANK[REQUIRED_LEVEL[action]]) reasons.push('KYC_LEVEL_INSUFFICIENT');

    // Age: only the identity provider's result counts.
    if (status !== 'APPROVED' || record?.ageVerified !== true) reasons.push('AGE_NOT_VERIFIED');

    // Jurisdiction: the deny-list always wins; an empty allow-list allows nobody.
    const country = status === 'APPROVED' ? (record?.country ?? null) : null;
    if (country === null) reasons.push('JURISDICTION_UNKNOWN');
    else if (config.deniedCountries.includes(country)) reasons.push('JURISDICTION_DENIED');
    else if (!config.allowedCountries.includes(country)) reasons.push('JURISDICTION_NOT_ALLOWED');

    // GeoIP can only add a refusal.
    if (ip !== null && ip !== '') {
      try {
        const geo = geoIp.lookupCountry(ip);
        if (geo !== null && config.deniedCountries.includes(geo)) reasons.push('GEO_IP_DENIED');
      } catch {
        reasons.push('GEO_IP_LOOKUP_FAILED');
      }
    }

    const screened = screening.get(userId);
    if (screened === null) reasons.push('SANCTIONS_NOT_SCREENED');
    else if (screened.status === 'MATCH') reasons.push('SANCTIONS_MATCH');
    else if (screened.status === 'POTENTIAL_MATCH') reasons.push('SANCTIONS_REVIEW_PENDING');
    else if (screened.kycProviderRef === null || screened.kycProviderRef !== kyc.providerRefOf(userId)) reasons.push('SANCTIONS_NOT_SCREENED');
    else if (screened.screenedAt + config.screeningMaxAgeMs <= clock.now()) reasons.push('SANCTIONS_SCREENING_STALE');

    if (cases.hasOpen(userId)) reasons.push('COMPLIANCE_CASE_OPEN');

    const consent = consents.check(userId, action);
    if (consent.missing.length > 0) reasons.push('CONSENT_MISSING');
    if (consent.outdated.length > 0) reasons.push('CONSENT_OUTDATED');

    if (action !== 'live.link_account' && !monitor.configured) reasons.push('MONITORING_NOT_CONFIGURED');
    return [...new Set(reasons)];
  }
}
