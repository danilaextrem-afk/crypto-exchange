import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Clock } from '../common/clock.ts';
import { AppError, ErrorCodes } from '../common/errors.ts';
import type { Logger } from '../common/logger.ts';
import { burnVerification, hashPassword, needsRehash, passwordProblem, verifyPassword } from '../common/passwords.ts';
import type { AuthConfig, EmailConfig } from '../config/config.ts';
import type { AuthResult, EmailVerificationView, UserSettings, UserView } from '../contracts/api-types.ts';
import type { Database } from '../db/database.ts';
import type { AuditLog } from '../security/audit-log.ts';
import { FailureStore } from '../security/failure-store.ts';
import type { MfaService } from './mfa-service.ts';
import type { ServerSecrets } from '../security/server-secrets.ts';
import { verificationEmail } from './email-sender.ts';
import type { EmailSender } from './email-sender.ts';

export const DEFAULT_SETTINGS: UserSettings = {
  hideBalances: false,
  confirmOrders: true,
  notifyOrderFills: true,
  deviceNotifications: true,
  notifyMarketMoves: false,
};

const SETTING_KEYS = Object.keys(DEFAULT_SETTINGS) as Array<keyof UserSettings>;
// Letters (any script), digits and the usual address punctuation; no spaces, quotes, <, >, commas.
const EMAIL_RE = /^[\p{L}\p{N}._%+'-]{1,64}@[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?(?:\.[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?)*\.\p{L}{2,24}$/u;
/** last_used_at / expiry are refreshed at most this often per session (keeps reads cheap). */
const TOUCH_EVERY_MS = 60 * 60 * 1000;
/** Default hard limit on a session's age (Phase 10), used when the configuration does not give one. */
const DEFAULT_SESSION_MAX_AGE_MS = 90 * 86_400_000;

export interface AuthContext {
  readonly userId: string;
  readonly sessionId: string;
}

export interface AccountHooks {
  /** Runs inside the registration transaction (demo account, welcome notification). */
  onUserCreated?(userId: string): void;
  onPasswordChanged?(userId: string): void;
  onEmailVerified?(userId: string): void;
  /** Phase 12: runs inside the deletion transaction, before the rows go (the books take the DEMO funds back). */
  onBeforeDelete?(userId: string): void;
  /** Final release: a new session was created by a sign-in (not by registration): «new sign-in» notice. */
  onSignedIn?(userId: string, client: string): void;
}

export type VerificationState = EmailVerificationView;

/** Optional parts: e-mail verification, registration limits per address and the audit trail. */
export interface AccountsSecurity {
  readonly email: EmailConfig;
  readonly sender: EmailSender;
  readonly secrets: ServerSecrets;
  readonly audit: AuditLog;
}

interface UserRow {
  id: string;
  email: string;
  display_name: string;
  password_hash: string;
  created_at: number;
  email_verified_at: number | null;
}

/** One of the user's own sessions, as shown in «devices» (the token itself is never returned). */
export interface SessionInfo {
  readonly id: string;
  readonly client: string;
  readonly createdAt: number;
  readonly lastUsedAt: number;
  readonly expiresAt: number;
  readonly current: boolean;
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * The account name is plain text: control, invisible and bidirectional-override characters are removed
 * (they are used to spoof names in staff lists and notices). Markup is NOT escaped here: every client renders it as text.
 */
export function cleanAccountName(raw: string): string {
  return raw.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, '').trim();
}

const USER_COLUMNS = 'id, email, display_name, password_hash, created_at, email_verified_at';

/**
 * Accounts and sessions.
 *  - passwords: scrypt with a random salt (common/passwords.ts), never stored or logged in clear;
 *  - sessions: random 256-bit tokens; only their SHA-256 is stored, so a database leak does not
 *    leak usable tokens; sliding expiry; logout, logout everywhere, and password change revokes
 *    every other session;
 *  - brute force: per-IP rate limit (HTTP layer) plus a lockout after repeated failures, counted in two
 *    tiers (Phase 10): per «e-mail + address» pair (low threshold: stops a guesser at once) and per
 *    e-mail over all addresses (high threshold: stops a distributed attack). The low tier is keyed by
 *    address on purpose: with a per-e-mail counter only, anybody could lock somebody else's account by
 *    typing wrong passwords for it. Unknown e-mails cost the same time as wrong passwords;
 *  - sessions: sliding expiry plus a hard limit on the age (SESSION_MAX_AGE_DAYS), so a stolen token
 *    that is used regularly still stops working.
 */
export class AccountsService {
  private readonly db: Database;
  private readonly config: AuthConfig;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly newId: () => string;
  private readonly hooks: AccountHooks;
  /** Failed logins per «e-mail + address» pair, per e-mail over all addresses, and failed password re-checks. Persistent. */
  private readonly failureStore: FailureStore;
  private readonly sessionMaxAgeMs: number;
  private readonly maxFailuresPerEmail: number;
  private readonly security: AccountsSecurity | null;
  private mfa: MfaService | null = null;
  private passkeyProbe: ((userId: string) => boolean) | null = null;

  constructor(options: { db: Database; config: AuthConfig; clock: Clock; logger: Logger; idFactory?: () => string; hooks?: AccountHooks; security?: AccountsSecurity }) {
    this.db = options.db;
    this.config = options.config;
    this.clock = options.clock;
    this.logger = options.logger;
    this.newId = options.idFactory ?? (() => randomUUID());
    this.hooks = options.hooks ?? {};
    this.security = options.security ?? null;
    this.failureStore = new FailureStore(options.db, this.security?.secrets ?? null);
    this.sessionMaxAgeMs = options.config.sessionMaxAgeMs ?? Math.max(DEFAULT_SESSION_MAX_AGE_MS, options.config.sessionTtlMs);
    this.maxFailuresPerEmail = options.config.maxLoginFailuresPerEmail ?? options.config.maxLoginFailures * 10;
  }

  /** E-mail verification is required for this server and the account has not been verified yet. */
  private verificationRequired(row: Pick<UserRow, 'email_verified_at'>): boolean {
    return this.security !== null && this.security.email.verification === 'required' && row.email_verified_at === null;
  }

  private toUserView(row: UserRow): UserView {
    return {
      id: row.id,
      email: row.email,
      displayName: row.display_name,
      createdAt: Number(row.created_at),
      emailVerified: row.email_verified_at !== null,
      emailVerificationRequired: this.verificationRequired(row),
    };
  }

  /** AI is open to verified accounts (or to everyone when verification is off). */
  canUseAi(userId: string): boolean {
    const row = this.db.get<{ email_verified_at: number | null }>('SELECT email_verified_at FROM users WHERE id = ?', userId);
    return row !== undefined && !this.verificationRequired(row);
  }

  private audit(event: Parameters<AuditLog['record']>[0], context: Parameters<AuditLog['record']>[1]): void {
    this.security?.audit.record(event, context);
  }

  setHooks(hooks: AccountHooks): void {
    Object.assign(this.hooks, hooks);
  }

  async register(input: { email: string; password: string; displayName: string | undefined }, client: string, ip: string | null = null): Promise<AuthResult> {
    const email = normalizeEmail(input.email);
    this.checkRegistrationLimit(ip);
    if (email.length > 254 || !EMAIL_RE.test(email)) throw new AppError(ErrorCodes.INVALID_REQUEST, 'Укажите корректный адрес почты', 400, { field: 'email' });
    const problem = passwordProblem(input.password, email);
    if (problem !== null) throw new AppError(ErrorCodes.WEAK_PASSWORD, problem, 400, { field: 'password' });
    if (this.findByEmail(email) !== undefined) throw this.emailTaken();
    const displayName = cleanAccountName(input.displayName ?? email.split('@')[0] ?? 'Пользователь').slice(0, 40) || 'Пользователь';
    const passwordHash = await hashPassword(input.password, this.config.scryptCost);
    const now = this.clock.now();
    const userId = `usr_${this.newId()}`;
    try {
      this.db.transaction(() => {
        this.db.run(
          'INSERT INTO users (id, email, display_name, password_hash, created_at, updated_at, password_changed_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          userId,
          email,
          displayName,
          passwordHash,
          now,
          now,
          now,
        );
        this.db.run('INSERT INTO user_settings (user_id, data, updated_at) VALUES (?, ?, ?)', userId, JSON.stringify(DEFAULT_SETTINGS), now);
        this.hooks.onUserCreated?.(userId);
      });
    } catch (error) {
      if (error instanceof Error && /UNIQUE constraint failed: users\.email/.test(error.message)) throw this.emailTaken();
      throw error;
    }
    this.logger.info('User registered', { userId });
    if (this.security !== null && ip !== null) this.db.run('INSERT INTO registration_log (ip_hash, created_at) VALUES (?, ?)', this.security.secrets.ipHash(ip), now);
    this.audit('auth.register', { userId, ip });
    const session = this.createSession(userId, client);
    let verification: VerificationState | null = null;
    if (this.verificationRequired({ email_verified_at: null })) verification = await this.issueCode(userId, email, ip, true);
    return { user: this.getUser(userId), session, ...(verification !== null ? { verification } : {}) };
  }

  async login(input: { email: string; password: string }, client: string, ip: string | null = null): Promise<AuthResult> {
    const email = normalizeEmail(input.email);
    const now = this.clock.now();
    const pairKey = failureKey(email, ip);
    const lockedUntil = Math.max(this.failureStore.lockedUntil('login-pair', pairKey, now), this.failureStore.lockedUntil('login-email', email, now));
    if (lockedUntil > now) {
      this.audit('auth.login_locked', { ip });
      throw new AppError(ErrorCodes.RATE_LIMITED, 'Слишком много неудачных попыток входа. Попробуйте позже.', 429, { retryAfterMs: lockedUntil - now });
    }
    const row = this.findByEmail(email);
    if (row === undefined) {
      await burnVerification(input.password, this.config.scryptCost);
      this.recordFailure(email, ip);
      this.audit('auth.login_failed', { ip, details: { reason: 'unknown_email' } });
      throw this.invalidCredentials();
    }
    if (!(await verifyPassword(input.password, row.password_hash))) {
      this.recordFailure(email, ip);
      this.logger.warn('Failed login', { userId: row.id });
      this.audit('auth.login_failed', { userId: row.id, ip, details: { reason: 'wrong_password' } });
      throw this.invalidCredentials();
    }
    // A correct password clears this address's counter. The e-mail-wide counter is left alone: it
    // counts guesses from everywhere and expires with its window.
    this.failureStore.clear('login-pair', pairKey);
    if (needsRehash(row.password_hash, this.config.scryptCost)) {
      const upgraded = await hashPassword(input.password, this.config.scryptCost);
      this.db.run('UPDATE users SET password_hash = ? WHERE id = ?', upgraded, row.id);
    }
    // Final release: with two-factor sign-in on, a correct password only opens the second step.
    if (this.mfa !== null && this.mfa.enabledFor(row.id)) {
      const challenge = this.mfa.challenge(row.id, client, ip);
      // Passkeys: `passkey: true` tells the website it may offer a passkey instead of the code.
      const passkey = this.passkeyProbe?.(row.id) === true;
      throw new AppError(ErrorCodes.MFA_REQUIRED, 'Введите код из приложения-аутентификатора', 401, { challenge: challenge.challenge, expiresAt: challenge.expiresAt, ...(passkey ? { passkey: true } : {}) });
    }
    return this.signIn(row, client, ip);
  }

  /** Final release: the second step of a sign-in with two-factor protection. */
  completeMfaLogin(challenge: string, code: string, ip: string | null): AuthResult {
    if (this.mfa === null) throw new AppError(ErrorCodes.NOT_FOUND, 'Not found', 404);
    const { userId, client, method } = this.mfa.complete(challenge, code, ip);
    // A recovery code is an account-recovery path: the session does NOT count as second-factor authenticated.
    return this.signIn(this.requireRow(userId), client, ip, method === 'totp' ? 'totp' : null);
  }

  /** Final release: the password check of a sensitive action (two-factor on/off), with the re-check lockout. */
  async confirmPassword(userId: string, password: string, ip: string | null): Promise<{ email: string }> {
    const row = this.requireRow(userId);
    await this.recheckPassword(row, password, 'Пароль указан неверно', ip);
    return { email: row.email };
  }

  /** Two-factor sign-in, when this server has it (always in the app; absent in some older tests). */
  get mfaService(): MfaService | null {
    return this.mfa;
  }

  setMfa(mfa: MfaService): void {
    this.mfa = mfa;
  }

  /** Passkeys: whether an account has a usable passkey (for the MFA_REQUIRED hint). */
  setPasskeyProbe(probe: (userId: string) => boolean): void {
    this.passkeyProbe = probe;
  }

  /**
   * Passkeys: the second step finished with a passkey instead of a code. `verified` runs the WebAuthn
   * checks; the MFA challenge, its attempt limit and the per-account MFA lockout apply as for codes.
   */
  completeMfaWithPasskey(challenge: string, ip: string | null, verified: (userId: string) => boolean): AuthResult {
    if (this.mfa === null) throw new AppError(ErrorCodes.NOT_FOUND, 'Not found', 404);
    const { userId, client } = this.mfa.completeWith(challenge, ip, verified);
    return this.signIn(this.requireRow(userId), client, ip, 'passkey');
  }

  /**
   * Passkeys: sign-in without a password, after a passkey assertion WITH user verification was checked
   * by the caller. The e-mail-wide lockout of password sign-in and the suspension still apply.
   */
  signInWithPasskey(userId: string, client: string, ip: string | null): AuthResult {
    const row = this.requireRow(userId);
    const now = this.clock.now();
    const lockedUntil = this.failureStore.lockedUntil('login-email', row.email, now);
    if (lockedUntil > now) {
      this.audit('auth.login_locked', { userId, ip, details: { method: 'passkey' } });
      throw new AppError(ErrorCodes.RATE_LIMITED, 'Слишком много неудачных попыток входа. Попробуйте позже.', 429, { retryAfterMs: lockedUntil - now });
    }
    return this.signIn(row, client, ip, 'passkey');
  }

  /**
   * LIVE trading: the second factor THIS session was authenticated with ('totp' after the TOTP step,
   * 'passkey' for a passkey sign-in or a passkey second step), or null for a password-only session.
   */
  sessionSecondFactor(sessionId: string, userId: string): 'totp' | 'passkey' | null {
    const now = this.clock.now();
    const value = this.db.get<{ second_factor: string | null }>(
      'SELECT s.second_factor FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ? AND s.user_id = ? AND s.expires_at > ? AND s.created_at + ? > ? AND u.suspended_at IS NULL',
      sessionId, userId, now, this.sessionMaxAgeMs, now,
    )?.second_factor ?? null;
    return value === 'totp' || value === 'passkey' ? value : null;
  }

  private signIn(row: UserRow, client: string, ip: string | null, secondFactor: 'totp' | 'passkey' | null = null): AuthResult {
    // Final release: a suspended account (reversible, by an administrator) gets no session.
    const suspended = this.db.get<{ suspended_at: number | null }>('SELECT suspended_at FROM users WHERE id = ?', row.id)?.suspended_at ?? null;
    if (suspended !== null) {
      this.audit('auth.login_suspended', { userId: row.id, ip });
      throw new AppError(ErrorCodes.ACCOUNT_SUSPENDED, 'Аккаунт приостановлен. Напишите в поддержку.', 403);
    }
    this.audit('auth.login', { userId: row.id, ip });
    const session = this.createSession(row.id, client, secondFactor);
    this.hooks.onSignedIn?.(row.id, client);
    return { user: this.toUserView(row), session };
  }

  /** Resolves a bearer token. Returns null for unknown, expired or revoked tokens. */
  authenticate(token: string): AuthContext | null {
    if (!/^vxs_[A-Za-z0-9_-]{40,60}$/.test(token)) return null;
    const row = this.db.get<{ id: string; user_id: string; created_at: number; last_used_at: number; expires_at: number }>(
      'SELECT id, user_id, created_at, last_used_at, expires_at FROM sessions WHERE token_hash = ?',
      hashToken(token),
    );
    const now = this.clock.now();
    if (row === undefined) return null;
    if (Number(row.expires_at) <= now) {
      this.db.run('DELETE FROM sessions WHERE id = ?', row.id);
      return null;
    }
    // Hard limit: a sliding session that is used every day still ends after SESSION_MAX_AGE_DAYS.
    const hardLimit = Number(row.created_at) + this.sessionMaxAgeMs;
    if (now >= hardLimit) {
      this.db.run('DELETE FROM sessions WHERE id = ?', row.id);
      this.audit('auth.session_aged_out', { userId: row.user_id });
      return null;
    }
    if (now - Number(row.last_used_at) > TOUCH_EVERY_MS) {
      this.db.run('UPDATE sessions SET last_used_at = ?, expires_at = ? WHERE id = ?', now, Math.min(now + this.config.sessionTtlMs, hardLimit), row.id);
    }
    return { userId: row.user_id, sessionId: row.id };
  }

  logout(sessionId: string, userId: string | null = null, ip: string | null = null): void {
    this.db.run('DELETE FROM sessions WHERE id = ?', sessionId);
    this.audit('auth.logout', { userId, ip });
  }

  /**
   * Ends every session of the account except the one making the request. Called after a change of the
   * second factor or the removal of a passkey: a session that was stolen earlier must not survive it.
   */
  revokeOtherSessions(auth: AuthContext, ip: string | null = null): number {
    const changes = this.db.run('DELETE FROM sessions WHERE user_id = ? AND id <> ?', auth.userId, auth.sessionId).changes;
    this.audit('auth.logout_all', { userId: auth.userId, ip, details: { sessions: changes, reason: 'security_change' } });
    return changes;
  }

  logoutAll(userId: string, ip: string | null = null): number {
    const changes = this.db.run('DELETE FROM sessions WHERE user_id = ?', userId).changes;
    this.audit('auth.logout_all', { userId, ip, details: { sessions: changes } });
    return changes;
  }

  // ---------------------------------------------------------------- e-mail verification

  verificationStatus(userId: string): VerificationState {
    const row = this.requireRow(userId);
    if (row.email_verified_at !== null) return { verified: true, resendAvailableAt: 0, codeExpiresAt: null, delivered: true };
    const pending = this.db.get<{ expires_at: number; sent_at: number }>('SELECT expires_at, sent_at FROM email_verifications WHERE user_id = ?', userId);
    const cooldown = this.security?.email.resendCooldownMs ?? 0;
    return { verified: false, resendAvailableAt: pending === undefined ? 0 : Number(pending.sent_at) + cooldown, codeExpiresAt: pending === undefined ? null : Number(pending.expires_at), delivered: pending !== undefined };
  }

  /** Sends a new code (the previous one stops working). Cooldown and a daily cap per account. */
  async resendVerification(userId: string, ip: string | null = null): Promise<VerificationState> {
    const row = this.requireRow(userId);
    if (row.email_verified_at !== null) return this.verificationStatus(userId);
    if (this.security === null || this.security.email.verification === 'off') {
      throw new AppError(ErrorCodes.FEATURE_DISABLED, 'Подтверждение почты на этом сервере не требуется', 409);
    }
    return this.issueCode(userId, row.email, ip, false);
  }

  verifyEmail(userId: string, code: string, ip: string | null = null): VerificationState {
    const row = this.requireRow(userId);
    if (row.email_verified_at !== null) return this.verificationStatus(userId);
    const security = this.security;
    if (security === null) throw new AppError(ErrorCodes.FEATURE_DISABLED, 'Подтверждение почты на этом сервере не требуется', 409);
    const pending = this.db.get<{ code_hash: string; expires_at: number; attempts: number }>('SELECT code_hash, expires_at, attempts FROM email_verifications WHERE user_id = ?', userId);
    const now = this.clock.now();
    if (pending === undefined) throw new AppError(ErrorCodes.VERIFICATION_CODE_EXPIRED, 'Кода нет или он устарел. Запросите новый код.', 400);
    if (Number(pending.expires_at) <= now) throw new AppError(ErrorCodes.VERIFICATION_CODE_EXPIRED, 'Срок действия кода истёк. Запросите новый код.', 400);
    if (Number(pending.attempts) >= security.email.maxAttempts) {
      throw new AppError(ErrorCodes.VERIFICATION_CODE_EXPIRED, 'Слишком много неверных попыток. Запросите новый код.', 400, { attemptsLeft: 0 });
    }
    const normalized = code.replace(/[\s-]/g, '');
    const expected = Buffer.from(String(pending.code_hash), 'hex');
    const actual = Buffer.from(security.secrets.hash('email-code', `${userId}:${normalized}`), 'hex');
    if (!/^\d{6}$/.test(normalized) || expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      const attempts = Number(pending.attempts) + 1;
      this.db.run('UPDATE email_verifications SET attempts = ? WHERE user_id = ?', attempts, userId);
      this.audit('auth.email_code_failed', { userId, ip, details: { attempts } });
      const left = Math.max(0, security.email.maxAttempts - attempts);
      throw new AppError(ErrorCodes.VERIFICATION_CODE_INVALID, left > 0 ? `Неверный код. Осталось попыток: ${left}.` : 'Неверный код. Попытки закончились — запросите новый код.', 400, { attemptsLeft: left });
    }
    this.db.transaction(() => {
      this.db.run('UPDATE users SET email_verified_at = ?, updated_at = ? WHERE id = ?', now, now, userId);
      this.db.run('DELETE FROM email_verifications WHERE user_id = ?', userId);
      this.hooks.onEmailVerified?.(userId);
    });
    this.audit('auth.email_verified', { userId, ip });
    this.logger.info('E-mail verified', { userId });
    return this.verificationStatus(userId);
  }

  private async issueCode(userId: string, email: string, ip: string | null, first: boolean): Promise<VerificationState> {
    const security = this.security;
    if (security === null) return this.verificationStatus(userId);
    const now = this.clock.now();
    const day = new Date(now).toISOString().slice(0, 10);
    const previous = this.db.get<{ sent_at: number; sends_day: string; sends: number }>('SELECT sent_at, sends_day, sends FROM email_verifications WHERE user_id = ?', userId);
    if (!first && previous !== undefined) {
      const availableAt = Number(previous.sent_at) + security.email.resendCooldownMs;
      if (availableAt > now) {
        throw new AppError(ErrorCodes.RATE_LIMITED, 'Новый код можно запросить чуть позже.', 429, { retryAfterMs: availableAt - now });
      }
      if (previous.sends_day === day && Number(previous.sends) >= security.email.maxSendsPerDay) {
        throw new AppError(ErrorCodes.RATE_LIMITED, 'На сегодня отправлено максимальное число кодов. Попробуйте завтра.', 429, { retryAfterMs: msUntilUtcMidnight(now) });
      }
    }
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const sends = previous !== undefined && previous.sends_day === day ? Number(previous.sends) + 1 : 1;
    this.db.run(
      'INSERT INTO email_verifications (user_id, code_hash, expires_at, attempts, sent_at, sends_day, sends) VALUES (?, ?, ?, 0, ?, ?, ?) ' +
        'ON CONFLICT(user_id) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0, sent_at = excluded.sent_at, sends_day = excluded.sends_day, sends = excluded.sends',
      userId,
      security.secrets.hash('email-code', `${userId}:${code}`),
      now + security.email.codeTtlMs,
      now,
      day,
      sends,
    );
    let delivered = true;
    try {
      await security.sender.send(verificationEmail(email, code, Math.round(security.email.codeTtlMs / 60_000)));
      this.audit('auth.email_code_sent', { userId, ip, details: { via: security.sender.name } });
    } catch (error) {
      delivered = false;
      // The account works; the app offers «send again». The cooldown does not apply to a failed send.
      this.db.run('UPDATE email_verifications SET sent_at = ? WHERE user_id = ?', now - security.email.resendCooldownMs, userId);
      this.logger.error('Verification e-mail could not be sent', { userId, via: security.sender.name, error });
    }
    return { ...this.verificationStatus(userId), delivered };
  }

  private checkRegistrationLimit(ip: string | null): void {
    const security = this.security;
    if (security === null || ip === null) return;
    const now = this.clock.now();
    this.db.run('DELETE FROM registration_log WHERE created_at < ?', now - 86_400_000);
    const hash = security.secrets.ipHash(ip);
    const count = Number(this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM registration_log WHERE ip_hash = ?', hash)?.n ?? 0);
    if (count >= this.config.registrationsPerIpPerDay) {
      const oldest = Number(this.db.get<{ t: number }>('SELECT MIN(created_at) AS t FROM registration_log WHERE ip_hash = ?', hash)?.t ?? now);
      this.audit('auth.register_blocked', { ip, details: { reason: 'ip_daily_limit' } });
      throw new AppError(ErrorCodes.RATE_LIMITED, 'С этого адреса сегодня создано слишком много аккаунтов. Попробуйте позже.', 429, { retryAfterMs: Math.max(1_000, oldest + 86_400_000 - now) });
    }
  }

  getUser(userId: string): UserView {
    return this.toUserView(this.requireRow(userId));
  }

  updateProfile(userId: string, patch: { displayName: string }): UserView {
    const displayName = cleanAccountName(patch.displayName);
    if (displayName === '') throw new AppError(ErrorCodes.INVALID_REQUEST, 'displayName must not be empty', 400, { field: 'displayName' });
    this.db.run('UPDATE users SET display_name = ?, updated_at = ? WHERE id = ?', displayName, this.clock.now(), userId);
    return this.getUser(userId);
  }

  getSettings(userId: string): UserSettings {
    const row = this.db.get<{ data: string }>('SELECT data FROM user_settings WHERE user_id = ?', userId);
    let stored: Partial<UserSettings>;
    try {
      stored = row === undefined ? {} : (JSON.parse(row.data) as Partial<UserSettings>);
    } catch {
      stored = {};
    }
    const result: Record<string, boolean> = {};
    for (const key of SETTING_KEYS) result[key] = typeof stored[key] === 'boolean' ? stored[key] : DEFAULT_SETTINGS[key];
    return result as unknown as UserSettings;
  }

  updateSettings(userId: string, patch: Partial<UserSettings>): UserSettings {
    const next = { ...this.getSettings(userId), ...patch };
    this.db.run(
      'INSERT INTO user_settings (user_id, data, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at',
      userId,
      JSON.stringify(next),
      this.clock.now(),
    );
    return next;
  }

  /** Keeps the current session, revokes every other one. */
  async changePassword(auth: AuthContext, currentPassword: string, newPassword: string, ip: string | null = null): Promise<void> {
    const row = this.requireRow(auth.userId);
    await this.recheckPassword(row, currentPassword, 'Текущий пароль указан неверно', ip);
    const problem = passwordProblem(newPassword, row.email);
    if (problem !== null) throw new AppError(ErrorCodes.WEAK_PASSWORD, problem, 400, { field: 'newPassword' });
    if (currentPassword === newPassword) throw new AppError(ErrorCodes.WEAK_PASSWORD, 'Новый пароль должен отличаться от текущего', 400, { field: 'newPassword' });
    const passwordHash = await hashPassword(newPassword, this.config.scryptCost);
    const now = this.clock.now();
    this.db.transaction(() => {
      this.db.run('UPDATE users SET password_hash = ?, password_changed_at = ?, updated_at = ? WHERE id = ?', passwordHash, now, now, auth.userId);
      this.db.run('DELETE FROM sessions WHERE user_id = ? AND id <> ?', auth.userId, auth.sessionId);
      this.hooks.onPasswordChanged?.(auth.userId);
    });
    this.logger.info('Password changed', { userId: auth.userId });
    this.audit('auth.password_changed', { userId: auth.userId });
  }

  /** Permanently deletes the account and every row that belongs to it (ON DELETE CASCADE). */
  async deleteAccount(userId: string, password: string, ip: string | null = null): Promise<void> {
    const row = this.requireRow(userId);
    await this.recheckPassword(row, password, 'Пароль указан неверно', ip);
    // Phase 12: inside one transaction the DEMO funds return to the system side, then the rows go.
    this.db.transaction(() => {
      this.hooks.onBeforeDelete?.(userId);
      this.db.run('DELETE FROM users WHERE id = ?', userId);
    });
    this.failureStore.clear('login-email', row.email);
    this.failureStore.clear('reauth', userId);
    this.logger.info('Account deleted', { userId });
    this.audit('account.deleted', { userId });
  }

  private createSession(userId: string, client: string, secondFactor: 'totp' | 'passkey' | null = null): AuthResult['session'] {
    const token = `vxs_${randomBytes(32).toString('base64url')}`;
    const now = this.clock.now();
    const expiresAt = now + this.config.sessionTtlMs;
    this.db.run(
      'INSERT INTO sessions (id, user_id, token_hash, client, created_at, last_used_at, expires_at, second_factor) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      `ses_${this.newId()}`,
      userId,
      hashToken(token),
      client.slice(0, 80),
      now,
      now,
      expiresAt,
      secondFactor,
    );
    // Housekeeping: expired sessions of this user.
    this.db.run('DELETE FROM sessions WHERE user_id = ? AND expires_at <= ?', userId, now);
    return { token, expiresAt };
  }

  private findByEmail(email: string): UserRow | undefined {
    return this.db.get<UserRow>(`SELECT ${USER_COLUMNS} FROM users WHERE email = ?`, email);
  }

  private requireRow(userId: string): UserRow {
    const row = this.db.get<UserRow>(`SELECT ${USER_COLUMNS} FROM users WHERE id = ?`, userId);
    if (row === undefined) throw new AppError(ErrorCodes.UNAUTHORIZED, 'Account no longer exists', 401);
    return row;
  }

  /** Counts one failed login in both tiers: this «e-mail + address» pair and the e-mail overall. */
  private recordFailure(email: string, ip: string | null): void {
    const now = this.clock.now();
    const window = this.config.lockoutMs;
    this.failureStore.bump('login-pair', failureKey(email, ip), this.config.maxLoginFailures, now, window);
    this.failureStore.bump('login-email', email, this.maxFailuresPerEmail, now, window);
  }

  /**
   * Password re-check for sensitive actions (change password, delete account). A stolen session token
   * must not be a free oracle for guessing the password: failures are counted per ACCOUNT (not per
   * address, the attacker may rotate addresses) and lock these checks for the lockout period.
   * Logging in with the right password still works while the re-check is locked.
   */
  private async recheckPassword(row: UserRow, password: string, message: string, ip: string | null): Promise<void> {
    const now = this.clock.now();
    const lockedUntil = this.failureStore.lockedUntil('reauth', row.id, now);
    if (lockedUntil > 0) {
      this.audit('auth.reauth_locked', { userId: row.id, ip });
      throw new AppError(ErrorCodes.RATE_LIMITED, 'Слишком много неверных паролей. Попробуйте позже.', 429, { retryAfterMs: lockedUntil - now });
    }
    if (await verifyPassword(password, row.password_hash)) {
      this.failureStore.clear('reauth', row.id);
      return;
    }
    this.failureStore.bump('reauth', row.id, this.config.maxLoginFailures, now, this.config.lockoutMs);
    this.audit('auth.reauth_failed', { userId: row.id, ip });
    throw this.invalidCredentials(message);
  }

  /** Removes counters whose window is over. Called from a timer. */
  purgeFailures(): number {
    return this.failureStore.purge(this.clock.now(), this.config.lockoutMs);
  }

  /** Deletes every expired or aged-out session (before: only the owner's, at their next login). */
  purgeSessions(): number {
    const now = this.clock.now();
    return this.db.run('DELETE FROM sessions WHERE expires_at <= ? OR created_at + ? <= ?', now, this.sessionMaxAgeMs, now).changes;
  }

  // ---------------------------------------------------------------- devices (sessions of one account)

  listSessions(auth: AuthContext): SessionInfo[] {
    const now = this.clock.now();
    return this.db
      .all<{ id: string; client: string; created_at: number; last_used_at: number; expires_at: number }>(
        'SELECT id, client, created_at, last_used_at, expires_at FROM sessions WHERE user_id = ? AND expires_at > ? ORDER BY last_used_at DESC, created_at DESC',
        auth.userId,
        now,
      )
      .map((row) => ({ id: row.id, client: row.client, createdAt: Number(row.created_at), lastUsedAt: Number(row.last_used_at), expiresAt: Number(row.expires_at), current: row.id === auth.sessionId }));
  }

  /** Ends one of the user's own sessions (another device). A session of somebody else looks like a missing one. */
  revokeSession(auth: AuthContext, sessionId: string, ip: string | null = null): void {
    const changes = this.db.run('DELETE FROM sessions WHERE id = ? AND user_id = ?', sessionId, auth.userId).changes;
    if (changes === 0) throw new AppError(ErrorCodes.NOT_FOUND, 'Session not found', 404);
    this.audit('auth.session_revoked', { userId: auth.userId, ip, details: { current: sessionId === auth.sessionId } });
  }

  private invalidCredentials(message = 'Неверная почта или пароль'): AppError {
    return new AppError(ErrorCodes.INVALID_CREDENTIALS, message, 401);
  }

  private emailTaken(): AppError {
    return new AppError(ErrorCodes.EMAIL_TAKEN, 'Аккаунт с этой почтой уже существует', 409, { field: 'email' });
  }
}

/** Key of the low tier: one e-mail from one address. Without an address (tests, internal calls) they share «-». */
function failureKey(email: string, ip: string | null): string {
  return `${email}\u0000${ip ?? '-'}`;
}

function msUntilUtcMidnight(now: number): number {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1) - now;
}
