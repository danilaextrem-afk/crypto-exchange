import { AppError, ErrorCodes } from '../common/errors.ts';
import type { ComplianceAction } from './gate.ts';
import type { ComplianceDeps } from './shared.ts';
import { recordDecision } from './shared.ts';

export const CONSENT_KEYS = ['terms', 'privacy', 'risk_disclosure', 'derivatives_risk'] as const;
export type ConsentKey = (typeof CONSENT_KEYS)[number];

export interface ConsentDocument {
  readonly key: ConsentKey;
  /** Changing it invalidates every earlier acceptance: everybody has to accept again. */
  readonly version: string;
  readonly title: string;
  /** false until a lawyer has approved the text of this version. Shown to clients; it does not by itself block acceptance. */
  readonly legalReviewed: boolean;
}

/**
 * Placeholder registry: the texts in docs/legal/drafts are drafts and are NOT approved by a lawyer.
 * Replace the versions only together with the approved texts.
 */
export const DEFAULT_CONSENT_DOCUMENTS: readonly ConsentDocument[] = [
  { key: 'terms', version: 'draft-1', title: 'Terms of use', legalReviewed: false },
  { key: 'privacy', version: 'draft-1', title: 'Privacy notice', legalReviewed: false },
  { key: 'risk_disclosure', version: 'draft-1', title: 'Risk disclosure', legalReviewed: false },
  { key: 'derivatives_risk', version: 'draft-1', title: 'Derivatives risk disclosure', legalReviewed: false },
];

/** Which acceptances each live action needs. */
export const REQUIRED_CONSENTS: Readonly<Record<ComplianceAction, readonly ConsentKey[]>> = {
  'live.link_account': ['terms', 'privacy', 'risk_disclosure'],
  'live.trade_spot': ['terms', 'privacy', 'risk_disclosure'],
  'live.trade_derivatives': ['terms', 'privacy', 'risk_disclosure', 'derivatives_risk'],
};

export interface ConsentStatus extends ConsentDocument {
  readonly accepted: boolean;
  readonly acceptedAt: number | null;
  /** The user accepted an earlier version only. */
  readonly outdated: boolean;
}

export class ConsentService {
  private readonly deps: ComplianceDeps;
  private readonly documents: readonly ConsentDocument[];

  constructor(deps: ComplianceDeps, documents: readonly ConsentDocument[] = DEFAULT_CONSENT_DOCUMENTS) {
    this.deps = deps;
    this.documents = documents;
  }

  current(key: ConsentKey): ConsentDocument {
    const doc = this.documents.find((d) => d.key === key);
    if (doc === undefined) throw new Error(`Consent document ${key} is not registered`);
    return doc;
  }

  list(userId: string): ConsentStatus[] {
    const rows = this.deps.db.all<{ doc_key: string; version: string; accepted_at: number }>('SELECT doc_key, version, accepted_at FROM compliance_consents WHERE user_id = ?', userId);
    return this.documents.map((doc) => {
      const latest = rows.filter((r) => r.doc_key === doc.key);
      const exact = latest.find((r) => r.version === doc.version);
      return { ...doc, accepted: exact !== undefined, acceptedAt: exact?.accepted_at ?? null, outdated: exact === undefined && latest.length > 0 };
    });
  }

  /** Per required document: 'ok', 'missing' (never accepted) or 'outdated' (an earlier version only). */
  check(userId: string, action: ComplianceAction): { missing: ConsentKey[]; outdated: ConsentKey[] } {
    const status = this.list(userId);
    const missing: ConsentKey[] = [];
    const outdated: ConsentKey[] = [];
    for (const key of REQUIRED_CONSENTS[action]) {
      const s = status.find((d) => d.key === key);
      if (s === undefined || s.accepted) continue;
      (s.outdated ? outdated : missing).push(key);
    }
    return { missing, outdated };
  }

  /** Records acceptance of the CURRENT version of each named document (anything else is refused). The IP is stored only as a keyed hash. */
  accept(userId: string, items: readonly { key: string; version: string }[], ip: string | null): ConsentStatus[] {
    const { db, clock, audit, ipHash } = this.deps;
    const known = items.map((item) => {
      const doc = this.documents.find((d) => d.key === item.key);
      if (doc === undefined) throw new AppError(ErrorCodes.INVALID_REQUEST, 'Unknown document', 400, { reason: 'UNKNOWN_DOCUMENT', document: String(item.key).slice(0, 30) });
      if (doc.version !== item.version) throw new AppError(ErrorCodes.INVALID_REQUEST, 'The document has a newer version', 409, { reason: 'VERSION_MISMATCH', document: doc.key, currentVersion: doc.version });
      return doc;
    });
    const hash = ip === null || ip === '' ? null : ipHash(ip);
    db.transaction(() => {
      for (const doc of known) {
        const added = db.run('INSERT OR IGNORE INTO compliance_consents (user_id, doc_key, version, accepted_at, ip_hash) VALUES (?, ?, ?, ?, ?)', userId, doc.key, doc.version, clock.now(), hash).changes;
        if (added === 1) recordDecision(this.deps, { userId, kind: 'CONSENT_ACCEPTED', outcome: doc.key, actor: 'user', ref: doc.version });
      }
    });
    for (const doc of known) audit('compliance.consent_accepted', { userId, ip, details: { document: doc.key, version: doc.version } });
    return this.list(userId);
  }
}
