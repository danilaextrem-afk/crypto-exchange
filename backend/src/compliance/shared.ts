import type { Clock } from '../common/clock.ts';
import type { Database } from '../db/database.ts';
import type { AuditEvent } from '../security/audit-log.ts';
import type { ComplianceConfig } from './config.ts';

export type AuditFn = (event: AuditEvent, context: { userId?: string; ip?: string | null; details?: Record<string, string | number | boolean | null> }) => void;

export interface ComplianceDeps {
  readonly db: Database;
  readonly clock: Clock;
  readonly audit: AuditFn;
  readonly config: ComplianceConfig;
  readonly newId: () => string;
  /** Keyed hash of an IP address (the same one the audit trail uses). */
  readonly ipHash: (ip: string) => string;
}

export const DECISION_KINDS = ['KYC_STARTED', 'KYC_STATUS', 'SCREENING', 'CASE_OPENED', 'CASE_DECIDED', 'CONSENT_ACCEPTED', 'RESTRICTION', 'ERASURE'] as const;
export type DecisionKind = (typeof DECISION_KINDS)[number];

const CODE_RE = /^[A-Z][A-Z0-9_]{1,39}$/;

/** Reason codes are short upper-case tokens; anything else (free text may carry personal data) is dropped. */
export function sanitizeCodes(input: readonly unknown[] | undefined, max = 10): string[] {
  const out: string[] = [];
  for (const item of input ?? []) {
    if (typeof item === 'string' && CODE_RE.test(item) && !out.includes(item)) out.push(item);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * The only reasons a provider may attach to a result. Anything else that looks like a code is stored as
 * OTHER_PROVIDER_REASON: an arbitrary token could be a document number or a name in capitals.
 * A real adapter maps its provider's reasons onto this list.
 */
export const PROVIDER_REASON_VOCABULARY: readonly string[] = [
  'DOCUMENT_OK',
  'DOCUMENT_UNREADABLE',
  'DOCUMENT_EXPIRED',
  'DOCUMENT_NOT_SUPPORTED',
  'DOCUMENT_TAMPERED',
  'FACE_MISMATCH',
  'LIVENESS_FAILED',
  'UNDERAGE',
  'AGE_NOT_CONFIRMED',
  'FRAUD_SUSPECTED',
  'DUPLICATE_IDENTITY',
  'COUNTRY_NOT_SUPPORTED',
  'ADDRESS_NOT_VERIFIED',
  'SOURCE_OF_FUNDS_NOT_VERIFIED',
  'MANUAL_REVIEW_APPROVED',
  'MANUAL_REVIEW_REJECTED',
  'SANCTIONS_LIST_HIT',
  'PEP_HIT',
  'ADVERSE_MEDIA',
  'NAME_SIMILARITY',
  'PROVIDER_NOT_CONFIGURED',
  'OTHER_PROVIDER_REASON',
];

/** Provider-supplied reasons: code-shaped values from the vocabulary are kept, other code-shaped ones become OTHER_PROVIDER_REASON, the rest is dropped. */
export function sanitizeProviderCodes(input: readonly unknown[] | undefined, max = 10): string[] {
  const out: string[] = [];
  for (const code of sanitizeCodes(input, 50)) {
    const mapped = PROVIDER_REASON_VOCABULARY.includes(code) ? code : 'OTHER_PROVIDER_REASON';
    if (!out.includes(mapped)) out.push(mapped);
    if (out.length >= max) break;
  }
  return out;
}

export function parseCodes(text: string): string[] {
  try {
    const value: unknown = JSON.parse(text);
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

/** Append-only log of compliance decisions (kept for the compliance retention period; the audit trail is purged sooner). */
export function recordDecision(deps: Pick<ComplianceDeps, 'db' | 'clock'>, entry: { userId: string; kind: DecisionKind; outcome: string; actor: string; reasonCodes?: readonly string[]; ref?: string | null }): void {
  deps.db.run(
    'INSERT INTO compliance_decisions (user_id, at, kind, outcome, actor, reason_codes, ref) VALUES (?, ?, ?, ?, ?, ?, ?)',
    entry.userId,
    deps.clock.now(),
    entry.kind,
    entry.outcome,
    entry.actor,
    JSON.stringify(sanitizeCodes(entry.reasonCodes)),
    entry.ref ?? null,
  );
}

/** Audit detail values must be short and plain; joins reason codes within the 80 character limit of the trail. */
export function joinCodes(codes: readonly string[]): string {
  let out = '';
  for (const code of codes) {
    const next = out === '' ? code : `${out} ${code}`;
    if (next.length > 80) break;
    out = next;
  }
  return out;
}
