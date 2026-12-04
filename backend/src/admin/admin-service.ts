/**
 * Final release — the administration of VeltriX: roles, permissions and the staff actions.
 *
 * Least privilege: a user has no staff role unless given one. Three roles, each with its own list of
 * permissions (ROLE_PERMISSIONS); the API checks the permission of every request on the server.
 *  - support:   overview, users (read, e-mail masked), support tickets (read, change progress);
 *  - moderator: overview, users (read, masked), community moderation;
 *  - admin:     everything, including roles, suspending accounts, ending sessions, feature flags,
 *               maintenance mode and the security trail.
 *
 * Every staff request needs two-factor sign-in switched on for the staff member. Critical actions
 * (roles, suspend/restore, end sessions, flags) also need the password again. Every action is written
 * to the audit trail. Nothing here deletes user data: suspension is reversible.
 */
import { sanitizeSupportText } from '../ai/support-service.ts';
import type { Clock } from '../common/clock.ts';
import { AppError, ErrorCodes } from '../common/errors.ts';
import type { Database } from '../db/database.ts';
import type { AuditEvent } from '../security/audit-log.ts';

export const ROLES = ['support', 'moderator', 'admin'] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = ['overview.read', 'users.read', 'users.email', 'users.suspend', 'users.sessions', 'roles.manage', 'tickets.read', 'tickets.update', 'community.moderate', 'flags.manage', 'security.read', 'compliance', 'finance.read'] as const;
export type Permission = (typeof PERMISSIONS)[number];

export const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  support: ['overview.read', 'users.read', 'tickets.read', 'tickets.update'],
  moderator: ['overview.read', 'users.read', 'community.moderate'],
  admin: PERMISSIONS,
};

export const TICKET_PROGRESS = ['open', 'in_progress', 'resolved'] as const;
export type TicketProgress = (typeof TICKET_PROGRESS)[number];
export const TICKET_PRIORITY = ['low', 'normal', 'high', 'urgent'] as const;
export type TicketPriority = (typeof TICKET_PRIORITY)[number];

/** «an…@example.com»: enough to recognise, not enough to collect. */
export function maskEmail(email: string): string {
  const [name = '', domain = ''] = email.split('@');
  return `${name.slice(0, 2)}…@${domain}`;
}

export interface AdminUserRow {
  readonly id: string;
  readonly email: string;
  readonly displayName: string;
  readonly createdAt: number;
  readonly emailVerified: boolean;
  readonly mfaEnabled: boolean;
  readonly suspendedAt: number | null;
  readonly roles: readonly Role[];
}

export interface AdminOptions {
  readonly db: Database;
  readonly clock: Clock;
  readonly audit: (event: AuditEvent, context: { userId?: string; ip?: string | null; details?: Record<string, string | number | boolean | null> }) => void;
  /** E-mails that get the admin role when their account exists (ADMIN_EMAILS). */
  readonly bootstrapAdmins: readonly string[];
}

export class AdminService {
  private readonly options: AdminOptions;

  constructor(options: AdminOptions) {
    this.options = options;
  }

  /** ADMIN_EMAILS: gives the admin role to those accounts (at start and when they register). */
  bootstrap(): number {
    let granted = 0;
    for (const email of this.options.bootstrapAdmins) {
      const row = this.options.db.get<{ id: string }>('SELECT id FROM users WHERE email = ?', email.trim().toLowerCase());
      if (row !== undefined && !this.rolesOf(row.id).includes('admin')) {
        this.options.db.run("INSERT OR IGNORE INTO user_roles (user_id, role, granted_by, granted_at) VALUES (?, 'admin', 'ADMIN_EMAILS', ?)", row.id, this.options.clock.now());
        this.options.audit('admin.role_changed', { userId: row.id, details: { role: 'admin', granted: true, by: 'ADMIN_EMAILS' } });
        granted += 1;
      }
    }
    return granted;
  }

  rolesOf(userId: string): Role[] {
    return this.options.db.all<{ role: Role }>('SELECT role FROM user_roles WHERE user_id = ? ORDER BY role', userId).map((r) => r.role);
  }

  permissionsOf(userId: string): Permission[] {
    const set = new Set<Permission>();
    for (const role of this.rolesOf(userId)) for (const p of ROLE_PERMISSIONS[role]) set.add(p);
    return PERMISSIONS.filter((p) => set.has(p));
  }

  /**
   * The gate of every staff request: a role with this permission AND two-factor sign-in on and verified by this session. A refusal
   * looks like a missing page for users without any role (the panel is not advertised to them).
   */
  require(userId: string, permission: Permission, ip: string | null, mfaEnabled: boolean, sessionVerified: boolean): void {
    const roles = this.rolesOf(userId);
    if (roles.length === 0) {
      this.options.audit('admin.access_denied', { userId, ip, details: { permission, reason: 'no_role' } });
      throw new AppError(ErrorCodes.NOT_FOUND, 'Not found', 404);
    }
    if (!mfaEnabled) {
      this.options.audit('admin.access_denied', { userId, ip, details: { permission, reason: 'no_mfa' } });
      throw new AppError(ErrorCodes.MFA_SETUP_REQUIRED, 'Для работы в панели администратора включите двухфакторный вход', 403);
    }
    if (!sessionVerified) {
      this.options.audit('admin.access_denied', { userId, ip, details: { permission, reason: 'no_session_mfa' } });
      throw new AppError(ErrorCodes.FORBIDDEN, 'Войдите заново с кодом двухфакторной аутентификации или passkey для доступа к панели администратора', 403, { reason: 'STRONG_AUTH_REQUIRED' });
    }
    if (!this.permissionsOf(userId).includes(permission)) {
      this.options.audit('admin.access_denied', { userId, ip, details: { permission, reason: 'no_permission' } });
      throw new AppError(ErrorCodes.FORBIDDEN, 'Недостаточно прав', 403, { permission });
    }
  }

  overview(extra: Record<string, unknown>): Record<string, unknown> {
    const { db, clock } = this.options;
    const now = clock.now();
    const n = (sql: string, ...args: Array<string | number>) => Number(db.get<{ n: number }>(sql, ...args)?.n ?? 0);
    return {
      users: { total: n('SELECT COUNT(*) AS n FROM users'), new24h: n('SELECT COUNT(*) AS n FROM users WHERE created_at > ?', now - 86_400_000), suspended: n('SELECT COUNT(*) AS n FROM users WHERE suspended_at IS NOT NULL'), withMfa: n('SELECT COUNT(*) AS n FROM users WHERE totp_enabled_at IS NOT NULL') },
      sessions: { active: n('SELECT COUNT(*) AS n FROM sessions WHERE expires_at > ?', now) },
      trading: { openOrders: n('SELECT COUNT(*) AS n FROM demo_orders WHERE is_open = 1'), trades24h: n('SELECT COUNT(*) AS n FROM demo_trades WHERE created_at > ?', now - 86_400_000) },
      tickets: { open: n("SELECT COUNT(*) AS n FROM support_tickets WHERE progress != 'resolved'"), urgent: n("SELECT COUNT(*) AS n FROM support_tickets WHERE progress != 'resolved' AND priority = 'urgent'") },
      security: { failedLogins24h: n("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'auth.login_failed' AND at > ?", now - 86_400_000), deniedStaff24h: n("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'admin.access_denied' AND at > ?", now - 86_400_000) },
      ...extra,
      serverTime: now,
    };
  }

  searchUsers(query: string, limit: number, withEmail: boolean): AdminUserRow[] {
    const q = query.trim().toLowerCase();
    const rows = this.options.db.all<{ id: string; email: string; display_name: string; created_at: number; email_verified_at: number | null; totp_enabled_at: number | null; suspended_at: number | null }>(
      "SELECT id, email, display_name, created_at, email_verified_at, totp_enabled_at, suspended_at FROM users WHERE (? = '' OR email LIKE ? ESCAPE '\\' OR id = ?) ORDER BY created_at DESC LIMIT ?",
      q,
      `${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`,
      q,
      limit,
    );
    return rows.map((r) => ({ id: r.id, email: withEmail ? r.email : maskEmail(r.email), displayName: r.display_name, createdAt: r.created_at, emailVerified: r.email_verified_at !== null, mfaEnabled: r.totp_enabled_at !== null, suspendedAt: r.suspended_at, roles: this.rolesOf(r.id) }));
  }

  user(userId: string, withEmail: boolean): AdminUserRow & { sessions: number; openOrders: number; tickets: number } {
    const row = this.searchUsers(userId, 1, withEmail)[0];
    if (row === undefined || row.id !== userId) throw new AppError(ErrorCodes.NOT_FOUND, 'User not found', 404);
    const n = (sql: string) => Number(this.options.db.get<{ n: number }>(sql, userId)?.n ?? 0);
    return { ...row, sessions: n('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?'), openOrders: n('SELECT COUNT(*) AS n FROM demo_orders WHERE user_id = ? AND is_open = 1'), tickets: n('SELECT COUNT(*) AS n FROM support_tickets WHERE user_id = ?') };
  }

  setRoles(actorId: string, userId: string, roles: readonly Role[], ip: string | null): Role[] {
    const { db, clock } = this.options;
    this.user(userId, false);
    const before = this.rolesOf(userId);
    // Never leave the platform without an administrator (and never lock yourself out by accident).
    if (before.includes('admin') && !roles.includes('admin')) {
      const admins = Number(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM user_roles WHERE role = 'admin'")?.n ?? 0);
      if (admins <= 1) throw new AppError(ErrorCodes.INVALID_REQUEST, 'Это последний администратор: сначала назначьте другого', 409);
    }
    db.transaction(() => {
      db.run('DELETE FROM user_roles WHERE user_id = ?', userId);
      for (const role of new Set(roles)) db.run('INSERT INTO user_roles (user_id, role, granted_by, granted_at) VALUES (?, ?, ?, ?)', userId, role, actorId, clock.now());
    });
    const after = this.rolesOf(userId);
    this.options.audit('admin.role_changed', { userId: actorId, ip, details: { target: userId, before: before.join(' ') || 'none', after: after.join(' ') || 'none' } });
    return after;
  }

  /** Reversible: the account can not sign in and every session ends. Data stays. */
  suspend(actorId: string, userId: string, reason: string, ip: string | null): void {
    if (actorId === userId) throw new AppError(ErrorCodes.INVALID_REQUEST, 'Нельзя приостановить собственный аккаунт', 409);
    if (this.rolesOf(userId).includes('admin')) throw new AppError(ErrorCodes.INVALID_REQUEST, 'Сначала снимите роль администратора', 409);
    this.user(userId, false);
    const { db, clock } = this.options;
    db.transaction(() => {
      db.run('UPDATE users SET suspended_at = ?, suspended_reason = ? WHERE id = ?', clock.now(), reason, userId);
      db.run('DELETE FROM sessions WHERE user_id = ?', userId);
    });
    this.options.audit('admin.user_suspended', { userId: actorId, ip, details: { target: userId } });
  }

  restore(actorId: string, userId: string, ip: string | null): void {
    this.user(userId, false);
    this.options.db.run('UPDATE users SET suspended_at = NULL, suspended_reason = NULL WHERE id = ?', userId);
    this.options.audit('admin.user_restored', { userId: actorId, ip, details: { target: userId } });
  }

  endSessions(actorId: string, userId: string, ip: string | null): number {
    this.user(userId, false);
    const ended = this.options.db.run('DELETE FROM sessions WHERE user_id = ?', userId).changes;
    this.options.audit('admin.sessions_revoked', { userId: actorId, ip, details: { target: userId, ended } });
    return ended;
  }

  tickets(progress: TicketProgress | null, limit: number, withEmail: boolean): Array<Record<string, unknown>> {
    const rows = this.options.db.all<{ id: string; user_id: string; email: string; category: string; subject: string; message: string; status: string; staff_reply: string | null; progress: string; priority: string; created_at: number; updated_at: number }>(
      'SELECT t.id, t.user_id, u.email, t.category, t.subject, t.message, t.status, t.staff_reply, t.progress, t.priority, t.created_at, t.updated_at FROM support_tickets t JOIN users u ON u.id = t.user_id WHERE (? IS NULL OR t.progress = ?) ORDER BY CASE t.priority WHEN \'urgent\' THEN 0 WHEN \'high\' THEN 1 WHEN \'normal\' THEN 2 ELSE 3 END, t.seq DESC LIMIT ?',
      progress,
      progress,
      limit,
    );
    return rows.map((r) => ({ id: r.id, userId: r.user_id, email: withEmail ? r.email : maskEmail(r.email), category: r.category, subject: r.subject, message: r.message, ...(r.staff_reply === null ? {} : { staffReply: r.staff_reply }), delivery: r.status, progress: r.progress, priority: r.priority, createdAt: r.created_at, updatedAt: r.updated_at }));
  }

  updateTicket(actorId: string, id: string, change: { progress?: TicketProgress; priority?: TicketPriority; reply?: string }, ip: string | null): void {
    const reply = change.reply === undefined ? null : sanitizeSupportText(change.reply).trim();
    if (reply === '') throw new AppError(ErrorCodes.INVALID_REQUEST, 'Reply is empty', 400);
    const done = this.options.db.run(
      'UPDATE support_tickets SET progress = COALESCE(?, progress), priority = COALESCE(?, priority), staff_reply = COALESCE(?, staff_reply), updated_at = ? WHERE id = ? AND (? IS NULL OR staff_reply IS NULL)',
      change.progress ?? null,
      change.priority ?? null,
      reply,
      this.options.clock.now(),
      id,
      reply,
    ).changes;
    if (done === 0) {
      if (reply !== null && this.options.db.get('SELECT id FROM support_tickets WHERE id = ?', id) !== undefined) {
        throw new AppError(ErrorCodes.TICKET_ALREADY_ANSWERED, 'Ticket already has a reply', 409);
      }
      throw new AppError(ErrorCodes.NOT_FOUND, 'Ticket not found', 404);
    }
    this.options.audit('admin.ticket_updated', { userId: actorId, ip, details: { ticket: id, progress: change.progress ?? null, priority: change.priority ?? null, replied: reply !== null } });
  }
}
