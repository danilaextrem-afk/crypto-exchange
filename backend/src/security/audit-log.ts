import type { Clock } from '../common/clock.ts';
import type { Database } from '../db/database.ts';
import type { ServerSecrets } from './server-secrets.ts';

export type AuditEvent =
  | 'auth.register'
  | 'auth.register_blocked'
  | 'auth.login'
  | 'auth.login_failed'
  | 'auth.login_locked'
  | 'auth.logout'
  | 'auth.logout_all'
  | 'auth.session_aged_out'
  | 'auth.password_changed'
  | 'auth.reauth_failed'
  | 'auth.reauth_locked'
  | 'auth.session_revoked'
  | 'auth.email_code_sent'
  | 'auth.email_code_failed'
  | 'auth.email_verified'
  | 'account.deleted'
  | 'trade.order_placed'
  | 'trade.order_cancelled'
  | 'futures.opened'
  | 'futures.closed'
  | 'futures.liquidated'
  | 'futures.protection_changed'
  | 'futures.stop_loss'
  | 'futures.take_profit'
  | 'demo.account_reset'
  | 'security.suspicious'
  | 'ai.blocked_unverified'
  | 'ops.access'
  | 'ops.denied'
  /** Phase 12: the execution price left / returned to the corridor of the reference venues. */
  | 'liquidity.quality'
  /** Phase 12: an order was refused because of that (LIQUIDITY_GUARD=block). */
  | 'liquidity.order_blocked'
  /** Phase 12: the reconciliation found that the books do not balance. */
  | 'accounting.mismatch'
  /** Final release: two-factor sign-in. */
  | 'auth.mfa_enabled'
  | 'auth.mfa_disabled'
  | 'auth.mfa_challenge'
  | 'auth.mfa_failed'
  | 'auth.mfa_locked'
  | 'auth.mfa_recovery_used'
  | 'auth.login_suspended'
  /** Final release: staff actions. */
  | 'admin.access_denied'
  | 'admin.role_changed'
  | 'admin.user_suspended'
  | 'admin.user_restored'
  | 'admin.sessions_revoked'
  | 'admin.flag_changed'
  | 'admin.ticket_updated'
  | 'admin.post_moderated'
  /** Passkeys (WebAuthn). */
  | 'auth.passkey_added'
  | 'auth.passkey_removed'
  | 'auth.passkey_renamed'
  | 'auth.passkey_login'
  | 'auth.passkey_failed'
  | 'auth.passkey_counter_regression'
  /** LIVE trading (src/live-trading). */
  | 'live.link_added'
  | 'live.link_removed'
  | 'live.order_placed'
  | 'live.order_amend_requested'
  | 'live.order_cancel_requested'
  | 'live.reconciliation_issue'
  | 'live.release_gate_changed'
  /** Compliance (KYC/AML readiness). */
  | 'compliance.kyc_started'
  | 'compliance.kyc_refused'
  | 'compliance.kyc_status'
  | 'compliance.webhook_rejected'
  | 'compliance.screening'
  | 'compliance.case_opened'
  | 'compliance.case_decided'
  | 'compliance.consent_accepted'
  | 'compliance.gate_decision'
  | 'compliance.monitor_denied'
  | 'compliance.export'
  | 'compliance.erasure';

export interface AuditEntry {
  readonly seq: number;
  readonly at: number;
  readonly event: AuditEvent;
  readonly userId: string | null;
  readonly ipHash: string | null;
  readonly details: Record<string, unknown>;
}

/** Only short, non-personal values are kept in `details`: never e-mails, passwords, codes or message text. */
const SAFE_DETAIL = /^[A-Za-z0-9 _.:/-]{0,80}$/;

/**
 * Security trail: who did what and when, for investigating abuse. Pseudonymous: user ids, IPs as
 * keyed hashes, no e-mail addresses or content. Purged after the retention period.
 */
export class AuditLog {
  private readonly db: Database;
  private readonly clock: Clock;
  private readonly secrets: ServerSecrets;
  private readonly retentionMs: number;

  constructor(options: { db: Database; clock: Clock; secrets: ServerSecrets; retentionDays?: number }) {
    this.db = options.db;
    this.clock = options.clock;
    this.secrets = options.secrets;
    this.retentionMs = (options.retentionDays ?? 90) * 86_400_000;
  }

  record(event: AuditEvent, context: { userId?: string | null; ip?: string | null; details?: Record<string, string | number | boolean | null> } = {}): void {
    const details: Record<string, string | number | boolean | null> = {};
    for (const [key, value] of Object.entries(context.details ?? {})) {
      if (!/^[A-Za-z][A-Za-z0-9_]{0,30}$/.test(key)) continue;
      if (typeof value === 'string' && !SAFE_DETAIL.test(value)) continue;
      details[key] = value;
    }
    const ipHash = context.ip === undefined || context.ip === null || context.ip === '' ? null : this.secrets.ipHash(context.ip);
    this.db.run('INSERT INTO audit_log (at, event, user_id, ip_hash, details) VALUES (?, ?, ?, ?, ?)', this.clock.now(), event, context.userId ?? null, ipHash, JSON.stringify(details));
  }

  recent(options: { limit: number; userId?: string; event?: string }): AuditEntry[] {
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (options.userId !== undefined) {
      where.push('user_id = ?');
      args.push(options.userId);
    }
    if (options.event !== undefined) {
      where.push('event = ?');
      args.push(options.event);
    }
    const sql = `SELECT seq, at, event, user_id, ip_hash, details FROM audit_log ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY seq DESC LIMIT ?`;
    return this.db.all<{ seq: number; at: number; event: string; user_id: string | null; ip_hash: string | null; details: string }>(sql, ...args, options.limit).map((row) => {
      let details: Record<string, unknown> = {};
      try {
        details = JSON.parse(row.details) as Record<string, unknown>;
      } catch {
        details = {};
      }
      return { seq: Number(row.seq), at: Number(row.at), event: row.event as AuditEvent, userId: row.user_id, ipHash: row.ip_hash, details };
    });
  }

  count(event: AuditEvent, sinceMs: number): number {
    return Number(this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM audit_log WHERE event = ? AND at >= ?', event, this.clock.now() - sinceMs)?.n ?? 0);
  }

  purge(): number {
    return this.db.run('DELETE FROM audit_log WHERE at < ?', this.clock.now() - this.retentionMs).changes;
  }
}
