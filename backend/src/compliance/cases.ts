import { AppError, ErrorCodes } from '../common/errors.ts';
import type { ProfileStore } from './profile.ts';
import type { ComplianceDeps } from './shared.ts';
import { parseCodes, recordDecision, sanitizeCodes } from './shared.ts';

export const CASE_KINDS = ['SANCTIONS_REVIEW', 'MONITORING_ALERT', 'MANUAL_REVIEW'] as const;
export type CaseKind = (typeof CASE_KINDS)[number];
export const CASE_STATUSES = ['OPEN', 'CLEARED', 'CONFIRMED'] as const;
export type CaseStatus = (typeof CASE_STATUSES)[number];
/** Staff give a reason as one of these codes: free text would put personal data into this database. */
export const DECISION_REASON_CODES = ['FALSE_POSITIVE', 'WITHIN_EXPECTED_ACTIVITY', 'VERIFIED_BY_OTHER_MEANS', 'CONFIRMED_SANCTIONS_MATCH', 'SUSPICIOUS_ACTIVITY', 'POLICY_VIOLATION', 'OTHER'] as const;
export type DecisionReasonCode = (typeof DECISION_REASON_CODES)[number];

export interface CaseRecord {
  readonly id: string;
  readonly userId: string;
  readonly kind: CaseKind;
  readonly status: CaseStatus;
  readonly reasonCodes: string[];
  readonly openedAt: number;
  readonly openedBy: string;
  readonly decidedAt: number | null;
  readonly decidedBy: string | null;
  readonly decisionReasonCode: string | null;
}

interface CaseRow {
  seq: number;
  id: string;
  user_id: string;
  kind: CaseKind;
  status: CaseStatus;
  reason_codes: string;
  opened_at: number;
  opened_by: string;
  decided_at: number | null;
  decided_by: string | null;
  decision_reason_code: string | null;
}

function toCase(row: CaseRow): CaseRecord {
  return { id: row.id, userId: row.user_id, kind: row.kind, status: row.status, reasonCodes: parseCodes(row.reason_codes), openedAt: row.opened_at, openedBy: row.opened_by, decidedAt: row.decided_at, decidedBy: row.decided_by, decisionReasonCode: row.decision_reason_code };
}

/** Manual-review cases for the staff with the `compliance` permission. Every opening and every decision is audited and logged. */
export class CaseService {
  private readonly deps: ComplianceDeps;
  private readonly profiles: ProfileStore;

  constructor(deps: ComplianceDeps, profiles: ProfileStore) {
    this.deps = deps;
    this.profiles = profiles;
  }

  hasOpen(userId: string): boolean {
    return this.deps.db.get('SELECT 1 AS x FROM compliance_cases WHERE user_id = ? AND status = ? LIMIT 1', userId, 'OPEN') !== undefined;
  }

  /** One open case per user and kind: a repeated trigger returns the existing case. */
  open(userId: string, kind: CaseKind, reasonCodes: readonly string[], openedBy: string, ip: string | null = null): { id: string; created: boolean } {
    const { db, clock, audit, newId } = this.deps;
    const existing = db.get<{ id: string }>("SELECT id FROM compliance_cases WHERE user_id = ? AND kind = ? AND status = 'OPEN'", userId, kind);
    if (existing !== undefined) return { id: existing.id, created: false };
    const id = `cas_${newId()}`;
    const codes = sanitizeCodes(reasonCodes);
    db.transaction(() => {
      db.run('INSERT INTO compliance_cases (id, user_id, kind, status, reason_codes, opened_at, opened_by) VALUES (?, ?, ?, ?, ?, ?, ?)', id, userId, kind, 'OPEN', JSON.stringify(codes), clock.now(), openedBy);
      recordDecision(this.deps, { userId, kind: 'CASE_OPENED', outcome: kind, actor: openedBy, reasonCodes: codes, ref: id });
    });
    audit('compliance.case_opened', { userId: openedBy === 'system' ? userId : openedBy, ip, details: { caseId: id, kind, subject: userId } });
    return { id, created: true };
  }

  get(id: string): CaseRecord | null {
    const row = this.deps.db.get<CaseRow>('SELECT * FROM compliance_cases WHERE id = ?', id);
    return row === undefined ? null : toCase(row);
  }

  queue(options: { status: CaseStatus | null; kind: CaseKind | null; limit: number; before: number | null }): { items: CaseRecord[]; nextCursor: number | null } {
    const rows = this.deps.db.all<CaseRow>(
      'SELECT * FROM compliance_cases WHERE (? IS NULL OR status = ?) AND (? IS NULL OR kind = ?) AND (? IS NULL OR seq < ?) ORDER BY seq DESC LIMIT ?',
      options.status,
      options.status,
      options.kind,
      options.kind,
      options.before,
      options.before,
      options.limit + 1,
    );
    const page = rows.slice(0, options.limit);
    return { items: page.map(toCase), nextCursor: rows.length > options.limit ? Number(page[page.length - 1]?.seq ?? 0) : null };
  }

  forUser(userId: string): CaseRecord[] {
    return this.deps.db.all<CaseRow>('SELECT * FROM compliance_cases WHERE user_id = ? ORDER BY seq', userId).map(toCase);
  }

  /**
   * approve = the concern is cleared; reject = it is confirmed and the account is restricted.
   * Nobody decides a case about their own account.
   */
  decide(actorId: string, id: string, decision: 'approve' | 'reject', reasonCode: DecisionReasonCode, ip: string | null): CaseRecord {
    const { db, clock, audit } = this.deps;
    const found = this.get(id);
    if (found === null) throw new AppError(ErrorCodes.NOT_FOUND, 'Not found', 404);
    if (found.userId === actorId) throw new AppError(ErrorCodes.FORBIDDEN, 'A case about your own account can not be decided by you', 403, { reason: 'SELF_REVIEW' });
    if (found.status !== 'OPEN') throw new AppError(ErrorCodes.INVALID_REQUEST, 'The case is already decided', 409, { reason: 'CASE_ALREADY_DECIDED' });
    const status: CaseStatus = decision === 'approve' ? 'CLEARED' : 'CONFIRMED';
    const now = clock.now();
    db.transaction(() => {
      const changed = db.run("UPDATE compliance_cases SET status = ?, decided_at = ?, decided_by = ?, decision_reason_code = ? WHERE id = ? AND status = 'OPEN'", status, now, actorId, reasonCode, id).changes;
      if (changed !== 1) throw new AppError(ErrorCodes.INVALID_REQUEST, 'The case is already decided', 409, { reason: 'CASE_ALREADY_DECIDED' });
      if (found.kind === 'SANCTIONS_REVIEW') {
        if (decision === 'approve') db.run("UPDATE compliance_screening SET status = 'CLEAR', screened_at = ?, reason_codes = ? WHERE user_id = ?", now, JSON.stringify([reasonCode]), found.userId);
        else db.run("UPDATE compliance_screening SET status = 'MATCH', reason_codes = ? WHERE user_id = ?", JSON.stringify([reasonCode]), found.userId);
      }
      if (decision === 'reject') this.profiles.restrict(found.userId, reasonCode, actorId);
      else if (found.kind === 'MANUAL_REVIEW') this.profiles.lift(found.userId, reasonCode, actorId);
      recordDecision(this.deps, { userId: found.userId, kind: 'CASE_DECIDED', outcome: status, actor: actorId, reasonCodes: [reasonCode], ref: id });
    });
    audit('compliance.case_decided', { userId: actorId, ip, details: { caseId: id, kind: found.kind, decision, reason: reasonCode, subject: found.userId } });
    return this.get(id) as CaseRecord;
  }
}
