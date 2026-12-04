import { parseCodes, recordDecision, sanitizeProviderCodes, joinCodes } from './shared.ts';
import type { ComplianceDeps } from './shared.ts';
import type { CaseService } from './cases.ts';
import type { KycService } from './kyc-service.ts';
import type { SanctionsScreeningProvider, ScreeningResult } from './providers.ts';

export type StoredScreeningStatus = 'CLEAR' | 'POTENTIAL_MATCH' | 'MATCH';

export interface ScreeningRecord {
  readonly userId: string;
  readonly status: StoredScreeningStatus;
  readonly screenedAt: number;
  readonly provider: string;
  readonly reference: string | null;
  /** Null for legacy results: never sufficient to grant access. */
  readonly kycProviderRef: string | null;
  readonly listsVersion: string | null;
  readonly reasonCodes: string[];
}

interface ScreeningRow {
  user_id: string;
  status: StoredScreeningStatus;
  screened_at: number;
  provider: string;
  reference: string | null;
  kyc_provider_ref: string | null;
  lists_version: string | null;
  reason_codes: string;
}

/**
 * Sanctions screening: on KYC approval and periodically. Without a provider nothing is ever stored as
 * clear: the user stays "not screened", which the gate refuses. A provider's CLEAR never overrides a
 * potential match or a match: only a staff decision on the case does.
 */
export class ScreeningService {
  private readonly deps: ComplianceDeps;
  private readonly provider: SanctionsScreeningProvider;
  private readonly kyc: KycService;
  private readonly cases: CaseService;

  constructor(deps: ComplianceDeps, provider: SanctionsScreeningProvider, kyc: KycService, cases: CaseService) {
    this.deps = deps;
    this.provider = provider;
    this.kyc = kyc;
    this.cases = cases;
  }

  get(userId: string): ScreeningRecord | null {
    const row = this.deps.db.get<ScreeningRow>('SELECT * FROM compliance_screening WHERE user_id = ?', userId);
    return row === undefined ? null : { userId: row.user_id, status: row.status, screenedAt: row.screened_at, provider: row.provider, reference: row.reference, kycProviderRef: row.kyc_provider_ref, listsVersion: row.lists_version, reasonCodes: parseCodes(row.reason_codes) };
  }

  async screenUser(userId: string, trigger: 'APPROVAL' | 'PERIODIC'): Promise<ScreeningResult> {
    const { db, clock, audit } = this.deps;
    const record = this.kyc.get(userId);
    const ref = this.kyc.providerRefOf(userId);
    if (record === null || ref === null || record.status !== 'APPROVED') return 'NOT_SCREENED';
    let outcome;
    try {
      outcome = await this.provider.screen({ userId, kycProviderRef: ref, country: record.country });
    } catch {
      audit('compliance.screening', { userId, details: { result: 'ERROR', trigger } });
      return 'NOT_SCREENED';
    }
    const codes = sanitizeProviderCodes(outcome.reasonCodes);
    if (outcome.result === 'NOT_SCREENED') {
      audit('compliance.screening', { userId, details: { result: 'NOT_SCREENED', trigger, reasons: joinCodes(codes) } });
      return 'NOT_SCREENED';
    }
    const applied = db.transaction(() => {
      // Provider I/O can complete after a new identity session was started.
      // Only the same currently approved identity may receive this result.
      const latest = this.kyc.get(userId);
      if (latest?.status !== 'APPROVED' || this.kyc.providerRefOf(userId) !== ref ||
          latest.country !== record.country || latest.level !== record.level ||
          latest.decidedAt !== record.decidedAt || latest.expiresAt !== record.expiresAt) return false;
      const previous = this.get(userId);
      // A new CLEAR cannot lift an existing review or match, including when
      // the user re-verifies. Preserve the original screening provenance.
      const held = outcome.result === 'CLEAR' && previous !== null && previous.status !== 'CLEAR';
      const effective = held ? previous.status : outcome.result;
      const now = clock.now();
      if (!held) db.run(
        `INSERT INTO compliance_screening (user_id, status, screened_at, provider, reference, lists_version, reason_codes, kyc_provider_ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET status = excluded.status, screened_at = excluded.screened_at, provider = excluded.provider, reference = excluded.reference, lists_version = excluded.lists_version, reason_codes = excluded.reason_codes, kyc_provider_ref = excluded.kyc_provider_ref`,
        userId,
        effective,
        now,
        this.provider.name,
        outcome.reference !== null && /^[A-Za-z0-9_.:-]{1,100}$/.test(outcome.reference) ? outcome.reference : null,
        outcome.listsVersion !== null && /^[A-Za-z0-9_.:-]{1,60}$/.test(outcome.listsVersion) ? outcome.listsVersion : null,
        JSON.stringify(codes),
        ref,
      );
      recordDecision(this.deps, { userId, kind: 'SCREENING', outcome: `${outcome.result}${effective === outcome.result ? '' : `>${effective}`}`, actor: 'system', reasonCodes: [`TRIGGER_${trigger}`, ...codes] });
      if (outcome.result !== 'CLEAR') this.cases.open(userId, 'SANCTIONS_REVIEW', codes, 'system');
      return true;
    });
    if (!applied) {
      audit('compliance.screening', { userId, details: { result: 'STALE_IDENTITY', trigger } });
      return 'NOT_SCREENED';
    }
    audit('compliance.screening', { userId, details: { result: outcome.result, trigger } });
    return outcome.result;
  }

  /** The periodic job: approved users whose screening is missing or older than the interval. */
  async rescreenDue(limit = 50): Promise<number> {
    const { db, clock, config } = this.deps;
    const now = clock.now();
    const due = db.all<{ user_id: string }>(
      `SELECT k.user_id FROM compliance_kyc k LEFT JOIN compliance_screening s ON s.user_id = k.user_id
       WHERE k.status = 'APPROVED' AND (k.expires_at IS NULL OR k.expires_at > ?)
         AND EXISTS (SELECT 1 FROM users u WHERE u.id = k.user_id)
         AND NOT EXISTS (SELECT 1 FROM compliance_profiles p WHERE p.user_id = k.user_id AND p.erasure_requested_at IS NOT NULL) AND (s.user_id IS NULL OR (s.status = 'CLEAR' AND (s.kyc_provider_ref IS NOT k.provider_ref OR s.screened_at <= ?)))
       ORDER BY COALESCE(s.screened_at, 0) LIMIT ?`,
      now,
      now - config.screeningIntervalMs,
      limit,
    );
    let done = 0;
    for (const { user_id: userId } of due) {
      const result = await this.screenUser(userId, 'PERIODIC');
      if (result !== 'NOT_SCREENED') done += 1;
    }
    return done;
  }
}
