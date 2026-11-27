import type { CaseService } from './cases.ts';
import type { KycService } from './kyc-service.ts';
import type { ProfileStore } from './profile.ts';
import type { ScreeningService } from './screening-service.ts';
import type { ComplianceDeps } from './shared.ts';
import { parseCodes, recordDecision } from './shared.ts';

const DAY = 86_400_000;
const WEBHOOK_EVENT_KEEP_MS = 7 * DAY;

type Category = 'kyc' | 'aml' | 'consent' | 'monitoring';

interface TableRule {
  readonly table: string;
  readonly category: Category;
  /** Fixed statements (no string building): delete the user's rows older than ?2, and count them with the newest start time. */
  readonly remove: string;
  readonly stat: string;
}

/**
 * Tables holding the user's compliance records and the moment each record's retention period starts.
 * The periods themselves are configuration PLACEHOLDERS (ComplianceConfig.retentionDays).
 */
const RULES: readonly TableRule[] = [
  { table: 'compliance_kyc', category: 'kyc', remove: 'DELETE FROM compliance_kyc WHERE user_id = ? AND COALESCE(decided_at, started_at) <= ?', stat: 'SELECT COUNT(*) AS n, MAX(COALESCE(decided_at, started_at)) AS newest FROM compliance_kyc WHERE user_id = ?' },
  { table: 'compliance_screening', category: 'aml', remove: 'DELETE FROM compliance_screening WHERE user_id = ? AND screened_at <= ?', stat: 'SELECT COUNT(*) AS n, MAX(screened_at) AS newest FROM compliance_screening WHERE user_id = ?' },
  { table: 'compliance_cases', category: 'aml', remove: 'DELETE FROM compliance_cases WHERE user_id = ? AND COALESCE(decided_at, opened_at) <= ?', stat: 'SELECT COUNT(*) AS n, MAX(COALESCE(decided_at, opened_at)) AS newest FROM compliance_cases WHERE user_id = ?' },
  { table: 'compliance_decisions', category: 'aml', remove: 'DELETE FROM compliance_decisions WHERE user_id = ? AND at <= ?', stat: 'SELECT COUNT(*) AS n, MAX(at) AS newest FROM compliance_decisions WHERE user_id = ?' },
  { table: 'compliance_consents', category: 'consent', remove: 'DELETE FROM compliance_consents WHERE user_id = ? AND accepted_at <= ?', stat: 'SELECT COUNT(*) AS n, MAX(accepted_at) AS newest FROM compliance_consents WHERE user_id = ?' },
  { table: 'compliance_monitor_events', category: 'monitoring', remove: 'DELETE FROM compliance_monitor_events WHERE user_id = ? AND at <= ?', stat: 'SELECT COUNT(*) AS n, MAX(at) AS newest FROM compliance_monitor_events WHERE user_id = ?' },
];

export interface ErasureReport {
  readonly requestedAt: number;
  /** Rows deleted now, by table. */
  readonly erased: Record<string, number>;
  /** Rows kept because their retention period has not ended (or an open case holds them), by table. */
  readonly retained: Record<string, { readonly count: number; readonly until: number | null }>;
  readonly holds: readonly ('OPEN_CASE' | 'RETENTION_PERIOD')[];
}

export class PrivacyService {
  private readonly deps: ComplianceDeps;
  private readonly kyc: KycService;
  private readonly screening: ScreeningService;
  private readonly cases: CaseService;
  private readonly profiles: ProfileStore;

  constructor(deps: ComplianceDeps, parts: { kyc: KycService; screening: ScreeningService; cases: CaseService; profiles: ProfileStore }) {
    this.deps = deps;
    this.kyc = parts.kyc;
    this.screening = parts.screening;
    this.cases = parts.cases;
    this.profiles = parts.profiles;
  }

  /** Everything compliance holds about THIS user (the caller passes the signed-in user's own id, never another). Staff identities are not named. */
  exportData(userId: string): Record<string, unknown> {
    const { db, clock } = this.deps;
    const kyc = this.kyc.get(userId);
    const screening = this.screening.get(userId);
    const profile = this.profiles.get(userId);
    return {
      generatedAt: clock.now(),
      kyc: kyc === null ? null : { provider: kyc.provider, status: kyc.status, requestedLevel: kyc.requestedLevel, level: kyc.level, country: kyc.country, ageVerified: kyc.ageVerified, reasonCodes: kyc.reasonCodes, startedAt: kyc.startedAt, decidedAt: kyc.decidedAt, expiresAt: kyc.expiresAt },
      screening: screening === null ? null : { status: screening.status, screenedAt: screening.screenedAt, provider: screening.provider, listsVersion: screening.listsVersion },
      restriction: profile?.restrictedAt != null ? { restrictedAt: profile.restrictedAt } : null,
      consents: db.all<{ doc_key: string; version: string; accepted_at: number; ip_hash: string | null }>('SELECT doc_key, version, accepted_at, ip_hash FROM compliance_consents WHERE user_id = ? ORDER BY accepted_at', userId).map((r) => ({ document: r.doc_key, version: r.version, acceptedAt: r.accepted_at, ipHash: r.ip_hash })),
      cases: this.cases.forUser(userId).map((c) => ({ kind: c.kind, status: c.status, openedAt: c.openedAt, decidedAt: c.decidedAt, decisionReasonCode: c.decisionReasonCode })),
      decisions: db.all<{ at: number; kind: string; outcome: string; actor: string; reason_codes: string }>('SELECT at, kind, outcome, actor, reason_codes FROM compliance_decisions WHERE user_id = ? ORDER BY seq', userId).map((d) => ({ at: d.at, kind: d.kind, outcome: d.outcome, by: d.actor === 'system' || d.actor === 'provider' || d.actor === 'user' ? d.actor : 'staff', reasonCodes: parseCodes(d.reason_codes) })),
      monitoredOrders: Number(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM compliance_monitor_events WHERE user_id = ?', userId)?.n ?? 0),
    };
  }

  /**
   * Erasure of the compliance records: deletes what is past its retention period, keeps the rest
   * until it is (a purge job removes it then), and keeps everything while a case is open. The request
   * itself is recorded. Data held by the identity provider is deleted by the provider's own process.
   */
  requestErasure(userId: string): ErasureReport {
    const now = this.deps.clock.now();
    this.profiles.markErasureRequested(userId);
    const report = this.sweepUser(userId, now);
    recordDecision(this.deps, { userId, kind: 'ERASURE', outcome: report.holds.length === 0 ? 'ERASED' : 'PARTIAL', actor: 'user', reasonCodes: report.holds.map(String) });
    // The record of the request itself is kept for the AML retention period; the marker makes the purge job find it.
    this.profiles.markErasureRequested(userId);
    this.deps.audit('compliance.erasure', { userId, details: { holds: report.holds.join(' '), erasedTables: Object.keys(report.erased).length } });
    return report;
  }

  private retentionMs(category: Category): number {
    return this.deps.config.retentionDays[category] * DAY;
  }

  private sweepUser(userId: string, now: number): ErasureReport {
    const { db } = this.deps;
    const erased: Record<string, number> = {};
    const retained: Record<string, { count: number; until: number | null }> = {};
    const openCase = this.cases.hasOpen(userId);
    const holds = new Set<'OPEN_CASE' | 'RETENTION_PERIOD'>();
    if (openCase) holds.add('OPEN_CASE');
    db.transaction(() => {
      for (const rule of RULES) {
        const ms = this.retentionMs(rule.category);
        const cutoff = now - ms;
        const deletable = openCase ? 0 : db.run(rule.remove, userId, cutoff).changes;
        if (deletable > 0) erased[rule.table] = deletable;
        const left = db.get<{ n: number; newest: number | null }>(rule.stat, userId);
        const n = Number(left?.n ?? 0);
        if (n > 0) {
          retained[rule.table] = { count: n, until: left?.newest == null ? null : Number(left.newest) + ms };
          if (!openCase) holds.add('RETENTION_PERIOD');
        }
      }
      const anyLeft = Object.keys(retained).length > 0;
      if (!anyLeft) db.run('DELETE FROM compliance_profiles WHERE user_id = ?', userId);
    });
    return { requestedAt: now, erased, retained, holds: [...holds] };
  }

  /** Housekeeping: finishes pending erasures whose holds have ended; drops old webhook ids and old monitoring events. */
  purgeExpired(): { users: number } {
    const { db, clock } = this.deps;
    const now = clock.now();
    db.run('DELETE FROM compliance_webhook_events WHERE received_at < ?', now - WEBHOOK_EVENT_KEEP_MS);
    db.run('DELETE FROM compliance_monitor_events WHERE at <= ?', now - this.retentionMs('monitoring'));
    const pending = db.all<{ user_id: string }>('SELECT user_id FROM compliance_profiles WHERE erasure_requested_at IS NOT NULL');
    for (const { user_id: userId } of pending) this.sweepUser(userId, now);
    return { users: pending.length };
  }
}
