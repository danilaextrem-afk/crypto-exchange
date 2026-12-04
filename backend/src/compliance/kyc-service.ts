import { AppError, ErrorCodes } from '../common/errors.ts';
import { normalizeCountry } from './config.ts';
import type { KycLevel, KycProvider, KycStatus, KycWebhookEvent } from './providers.ts';
import { KYC_LEVELS, KycProviderError, KycWebhookError } from './providers.ts';
import type { ComplianceDeps } from './shared.ts';
import { joinCodes, parseCodes, recordDecision, sanitizeProviderCodes } from './shared.ts';

/** Allowed moves. Anything else is refused: for instance a rejected or expired identity never becomes approved without a new session. */
export const KYC_TRANSITIONS: Readonly<Record<KycStatus, readonly KycStatus[]>> = {
  NOT_STARTED: ['PENDING'],
  PENDING: ['APPROVED', 'REJECTED', 'EXPIRED'],
  APPROVED: ['EXPIRED', 'REJECTED', 'PENDING'],
  REJECTED: ['PENDING'],
  EXPIRED: ['PENDING'],
};

export interface KycRecord {
  readonly userId: string;
  readonly provider: string;
  readonly status: KycStatus;
  readonly requestedLevel: KycLevel;
  readonly level: KycLevel | null;
  readonly country: string | null;
  readonly ageVerified: boolean;
  readonly reasonCodes: string[];
  readonly startedAt: number;
  readonly decidedAt: number | null;
  readonly expiresAt: number | null;
  readonly updatedAt: number;
}

interface KycRow {
  user_id: string;
  provider: string;
  provider_ref: string;
  status: KycStatus;
  requested_level: KycLevel;
  level: KycLevel | null;
  country: string | null;
  age_verified: number;
  reason_codes: string;
  started_at: number;
  decided_at: number | null;
  expires_at: number | null;
  last_event_at: number | null;
  updated_at: number;
}

export type WebhookOutcome =
  | { readonly kind: 'applied'; readonly userId: string; readonly status: KycStatus }
  | { readonly kind: 'duplicate' }
  | { readonly kind: 'ignored'; readonly reason: 'STALE_EVENT' | 'NO_CHANGE' };

/** Called after a verification is APPROVED (the screening runs on approval). Errors are caught here. */
export type OnApproved = (userId: string) => Promise<void>;

/** null (the provider needs no page) or an absolute https URL: no credentials, no control characters or spaces, at most 2000 characters. */
export function isSafeRedirectUrl(value: string | null): boolean {
  if (value === null) return true;
  if (value.length > 2000 || /[\u0000-\u0020\u007F-\u009F\\]/.test(value)) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === 'https:' && url.hostname !== '' && url.username === '' && url.password === '' && /^https:\/\/[^/?#]/.test(value);
}

export const LEVEL_RANK: Readonly<Record<KycLevel, number>> = { L1: 1, L2: 2 };

function toRecord(row: KycRow): KycRecord {
  return {
    userId: row.user_id,
    provider: row.provider,
    status: row.status,
    requestedLevel: row.requested_level,
    level: row.level,
    country: row.country,
    ageVerified: row.age_verified === 1,
    reasonCodes: parseCodes(row.reason_codes),
    startedAt: row.started_at,
    decidedAt: row.decided_at,
    expiresAt: row.expires_at,
    updatedAt: row.updated_at,
  };
}

export class KycService {
  private readonly deps: ComplianceDeps;
  private readonly provider: KycProvider;
  private onApproved: OnApproved | null = null;

  constructor(deps: ComplianceDeps, provider: KycProvider) {
    this.deps = deps;
    this.provider = provider;
  }

  get providerKind(): KycProvider['kind'] {
    return this.provider.kind;
  }

  setOnApproved(hook: OnApproved): void {
    this.onApproved = hook;
  }

  /** The stored record; a user who never started has none (NOT_STARTED). The expiry date is applied here too, so a late sweeper never lets an expired approval pass. */
  get(userId: string): KycRecord | null {
    const row = this.deps.db.get<KycRow>('SELECT * FROM compliance_kyc WHERE user_id = ?', userId);
    if (row === undefined) return null;
    const record = toRecord(row);
    if (record.status === 'APPROVED' && record.expiresAt !== null && record.expiresAt <= this.deps.clock.now()) return { ...record, status: 'EXPIRED' };
    return record;
  }

  status(userId: string): KycStatus {
    return this.get(userId)?.status ?? 'NOT_STARTED';
  }

  userIdOfRef(providerRef: string): string | null {
    return this.deps.db.get<{ user_id: string }>('SELECT user_id FROM compliance_kyc WHERE provider_ref = ?', providerRef)?.user_id ?? null;
  }

  providerRefOf(userId: string): string | null {
    return this.deps.db.get<{ provider_ref: string }>('SELECT provider_ref FROM compliance_kyc WHERE user_id = ?', userId)?.provider_ref ?? null;
  }

  /** Starts a verification session for the signed-in user (only ever for themselves). */
  async start(userId: string, level: KycLevel, ip: string | null): Promise<{ status: KycStatus; redirectUrl: string | null; expiresAt: number | null }> {
    const { db, clock, audit } = this.deps;
    if (!KYC_LEVELS.includes(level)) throw new AppError(ErrorCodes.INVALID_REQUEST, 'Unknown verification level', 400);
    const before = db.get<KycRow>('SELECT * FROM compliance_kyc WHERE user_id = ?', userId);
    const current = this.get(userId);
    const from: KycStatus = current?.status ?? 'NOT_STARTED';
    const grantedLevel = current?.level ?? null;
    const upgrade = from === 'APPROVED' && grantedLevel !== null && LEVEL_RANK[level] > LEVEL_RANK[grantedLevel];
    if (from === 'PENDING') throw new AppError(ErrorCodes.INVALID_REQUEST, 'A verification is already in progress', 409, { reason: 'KYC_ALREADY_PENDING' });
    if (from === 'APPROVED' && !upgrade) throw new AppError(ErrorCodes.INVALID_REQUEST, 'The identity is already verified at this level', 409, { reason: 'KYC_ALREADY_APPROVED' });
    if (!KYC_TRANSITIONS[from].includes('PENDING')) throw new AppError(ErrorCodes.INVALID_REQUEST, 'Verification can not be started now', 409);
    let session;
    try {
      session = await this.provider.startSession({ userId, level, correlationId: this.deps.newId() });
    } catch (error) {
      if (error instanceof KycProviderError && error.code === 'NOT_CONFIGURED') throw new AppError(ErrorCodes.FEATURE_DISABLED, 'Identity verification is not available', 503, { reason: 'KYC_PROVIDER_NOT_CONFIGURED' });
      throw new AppError(ErrorCodes.UPSTREAM_UNAVAILABLE, 'Identity verification is temporarily unavailable', 503);
    }
    if (!/^[A-Za-z0-9_.:-]{8,100}$/.test(session.providerRef)) throw new AppError(ErrorCodes.UPSTREAM_UNAVAILABLE, 'Identity verification is temporarily unavailable', 503);
    if (!isSafeRedirectUrl(session.redirectUrl)) {
      // A link we would hand to the app must be a plain https URL: never a script, data or relative address, never one that carries credentials.
      audit('compliance.kyc_refused', { userId, ip, details: { reason: 'UNSAFE_REDIRECT_URL' } });
      throw new AppError(ErrorCodes.UPSTREAM_UNAVAILABLE, 'Identity verification is temporarily unavailable', 503);
    }
    const now = clock.now();
    db.transaction(() => {
      // A provider request can return after another start or a webhook has
      // changed this identity. Never replace the newer committed session.
      const latest = db.get<KycRow>('SELECT * FROM compliance_kyc WHERE user_id = ?', userId);
      if (JSON.stringify(latest) !== JSON.stringify(before)) {
        throw new AppError(ErrorCodes.INVALID_REQUEST, 'Verification state changed; refresh and retry', 409, { reason: 'KYC_STATE_CHANGED' });
      }
      if (before?.provider_ref === session.providerRef) {
        throw new AppError(ErrorCodes.UPSTREAM_UNAVAILABLE, 'Identity verification is temporarily unavailable', 503);
      }
      db.run(
        `INSERT INTO compliance_kyc (user_id, provider, provider_ref, status, requested_level, level, country, age_verified, reason_codes, started_at, decided_at, expires_at, last_event_at, updated_at)
         VALUES (?, ?, ?, 'PENDING', ?, NULL, NULL, 0, '[]', ?, NULL, NULL, NULL, ?)
         ON CONFLICT(user_id) DO UPDATE SET provider = excluded.provider, provider_ref = excluded.provider_ref, status = 'PENDING', requested_level = excluded.requested_level, level = NULL, country = NULL,
           age_verified = 0, reason_codes = '[]', started_at = excluded.started_at, decided_at = NULL, expires_at = NULL, last_event_at = NULL, updated_at = excluded.updated_at`,
        userId,
        this.provider.name,
        session.providerRef,
        level,
        now,
        now,
      );
      recordDecision(this.deps, { userId, kind: 'KYC_STARTED', outcome: `${from}>PENDING`, actor: 'user', reasonCodes: [`LEVEL_${level}`] });
    });
    audit('compliance.kyc_started', { userId, ip, details: { level, from } });
    return { status: 'PENDING', redirectUrl: session.redirectUrl, expiresAt: session.expiresAt };
  }

  /**
   * The signed webhook. Order: signature (provider adapter) -> age of the signed timestamp -> shape ->
   * replay (event id) -> owner of the reference -> allowed transition -> write. Nothing is written
   * for a refused delivery except the audit entry.
   */
  async handleWebhook(rawBody: string, headers: Readonly<Record<string, string>>, ip: string | null): Promise<WebhookOutcome> {
    const { db, clock, audit, config } = this.deps;
    const now = clock.now();
    let event: KycWebhookEvent;
    try {
      event = this.provider.parseWebhook(rawBody, headers);
    } catch (error) {
      const code = error instanceof KycWebhookError ? error.code : 'MALFORMED_PAYLOAD';
      audit('compliance.webhook_rejected', { ip, details: { reason: code } });
      if (code === 'MALFORMED_PAYLOAD') throw new AppError(ErrorCodes.INVALID_REQUEST, 'Webhook payload is not acceptable', 400, { reason: code });
      throw new AppError(ErrorCodes.UNAUTHORIZED, 'Webhook signature is not valid', 401);
    }
    if (Math.abs(now - event.signedAt) > config.webhookToleranceMs) {
      audit('compliance.webhook_rejected', { ip, details: { reason: 'STALE_TIMESTAMP' } });
      throw new AppError(ErrorCodes.INVALID_REQUEST, 'Webhook timestamp is outside the accepted window', 400, { reason: 'STALE_TIMESTAMP' });
    }
    if (!/^[A-Za-z0-9_.:-]{6,100}$/.test(event.eventId) || !/^[A-Za-z0-9_.:-]{8,100}$/.test(event.providerRef)) {
      audit('compliance.webhook_rejected', { ip, details: { reason: 'MALFORMED_PAYLOAD' } });
      throw new AppError(ErrorCodes.INVALID_REQUEST, 'Webhook payload is not acceptable', 400, { reason: 'MALFORMED_PAYLOAD' });
    }
    if (db.get('SELECT 1 AS x FROM compliance_webhook_events WHERE provider = ? AND event_id = ?', this.provider.name, event.eventId) !== undefined) {
      audit('compliance.webhook_rejected', { ip, details: { reason: 'REPLAY' } });
      return { kind: 'duplicate' };
    }
    const row = db.get<KycRow>('SELECT * FROM compliance_kyc WHERE provider_ref = ? AND provider = ?', event.providerRef, this.provider.name);
    if (row === undefined) {
      audit('compliance.webhook_rejected', { ip, details: { reason: 'UNKNOWN_REFERENCE' } });
      throw new AppError(ErrorCodes.NOT_FOUND, 'Not found', 404);
    }
    if (row.last_event_at !== null && event.occurredAt < row.last_event_at) {
      db.run('INSERT INTO compliance_webhook_events (provider, event_id, received_at) VALUES (?, ?, ?)', this.provider.name, event.eventId, now);
      audit('compliance.webhook_rejected', { userId: row.user_id, ip, details: { reason: 'STALE_EVENT' } });
      return { kind: 'ignored', reason: 'STALE_EVENT' };
    }
    if (event.status === row.status && event.status === 'PENDING') {
      db.run('INSERT INTO compliance_webhook_events (provider, event_id, received_at) VALUES (?, ?, ?)', this.provider.name, event.eventId, now);
      return { kind: 'ignored', reason: 'NO_CHANGE' };
    }
    if (!KYC_TRANSITIONS[row.status].includes(event.status) || event.status === 'PENDING') {
      audit('compliance.webhook_rejected', { userId: row.user_id, ip, details: { reason: 'ILLEGAL_TRANSITION', from: row.status, to: event.status } });
      throw new AppError(ErrorCodes.INVALID_REQUEST, 'This status change is not allowed', 409, { reason: 'ILLEGAL_TRANSITION' });
    }
    const approved = event.status === 'APPROVED';
    const level = approved ? (event.level !== null && KYC_LEVELS.includes(event.level) ? event.level : row.requested_level) : null;
    const country = approved ? normalizeCountry(event.country) : null;
    const codes = sanitizeProviderCodes(event.reasonCodes);
    const expiresAt = approved ? (event.expiresAt !== null && event.expiresAt > now ? event.expiresAt : now + config.kycValidityMs) : null;
    db.transaction(() => {
      db.run('INSERT INTO compliance_webhook_events (provider, event_id, received_at) VALUES (?, ?, ?)', this.provider.name, event.eventId, now);
      db.run(
        'UPDATE compliance_kyc SET status = ?, level = ?, country = ?, age_verified = ?, reason_codes = ?, decided_at = ?, expires_at = ?, last_event_at = ?, updated_at = ? WHERE user_id = ?',
        event.status,
        level,
        country,
        approved && event.ageVerified ? 1 : 0,
        JSON.stringify(codes),
        now,
        expiresAt,
        event.occurredAt,
        now,
        row.user_id,
      );
      recordDecision(this.deps, { userId: row.user_id, kind: 'KYC_STATUS', outcome: `${row.status}>${event.status}`, actor: 'provider', reasonCodes: codes, ref: row.provider_ref });
    });
    audit('compliance.kyc_status', { userId: row.user_id, ip, details: { from: row.status, to: event.status, level, reasons: joinCodes(codes) } });
    if (approved && this.onApproved !== null) {
      try {
        await this.onApproved(row.user_id);
      } catch {
        audit('compliance.screening', { userId: row.user_id, details: { result: 'ERROR' } });
      }
    }
    return { kind: 'applied', userId: row.user_id, status: event.status };
  }

  /** Marks approvals whose time ran out as EXPIRED (the gate already refuses them; this makes the status visible). */
  expireDue(): number {
    const { db, clock, audit } = this.deps;
    const now = clock.now();
    const due = db.all<{ user_id: string }>("SELECT user_id FROM compliance_kyc WHERE status = 'APPROVED' AND expires_at IS NOT NULL AND expires_at <= ?", now);
    for (const { user_id: userId } of due) {
      db.transaction(() => {
        db.run("UPDATE compliance_kyc SET status = 'EXPIRED', reason_codes = '[\"VALIDITY_ENDED\"]', updated_at = ? WHERE user_id = ? AND status = 'APPROVED'", now, userId);
        recordDecision(this.deps, { userId, kind: 'KYC_STATUS', outcome: 'APPROVED>EXPIRED', actor: 'system', reasonCodes: ['VALIDITY_ENDED'] });
      });
      audit('compliance.kyc_status', { userId, details: { from: 'APPROVED', to: 'EXPIRED', level: null, reasons: 'VALIDITY_ENDED' } });
    }
    return due.length;
  }
}
