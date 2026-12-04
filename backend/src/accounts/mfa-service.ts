/**
 * Final release — two-factor sign-in with an authenticator app (TOTP) and one-time recovery codes.
 *
 *   setup(password)  → a new seed (sealed in the database), shown ONCE as text and as an otpauth link
 *   enable(code)     → the first correct code switches it on and returns 8 recovery codes, shown once
 *   sign-in          → after a correct password the server answers MFA_REQUIRED with a challenge that
 *                      lives 5 minutes and accepts at most 5 codes; POST /v1/auth/mfa finishes it
 *   disable(password, code)
 *
 * Protections: a code is accepted once (the step is remembered); failures are counted per account and
 * lock the second step for the lockout period; the challenge, not the password, is what the second
 * request carries; seeds are encrypted with a key derived from the server secret; recovery codes are
 * stored only as keyed hashes. Everything is written to the audit trail without codes or seeds.
 */
import { randomBytes } from 'node:crypto';
import type { Clock } from '../common/clock.ts';
import { AppError, ErrorCodes } from '../common/errors.ts';
import type { Database } from '../db/database.ts';
import type { AuditEvent } from '../security/audit-log.ts';
import { FailureStore } from '../security/failure-store.ts';
import type { ServerSecrets } from '../security/server-secrets.ts';
import { matchTotp, newTotpSecret, otpauthUri } from '../security/totp.ts';

const SEAL_PURPOSE = 'totp-seed';
export const CHALLENGE_TTL_MS = 5 * 60_000;
const CHALLENGE_ATTEMPTS = 5;
const RECOVERY_CODES = 8;

export interface MfaStatus {
  readonly enabled: boolean;
  readonly enabledAt: number | null;
  readonly recoveryCodesLeft: number;
}

export interface MfaOptions {
  readonly db: Database;
  readonly clock: Clock;
  readonly secrets: ServerSecrets;
  readonly maxFailures: number;
  readonly lockoutMs: number;
  readonly audit: (event: AuditEvent, context: { userId?: string; ip?: string | null; details?: Record<string, string | number | boolean | null> }) => void;
}

/** «abcd-efgh»: 8 characters from an alphabet without look-alikes (no 0/o, 1/l/i). */
function recoveryCode(): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = randomBytes(8);
  const chars = [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
  return `${chars.slice(0, 4)}-${chars.slice(4)}`;
}

export class MfaService {
  private readonly options: MfaOptions;
  private readonly failures: FailureStore;

  constructor(options: MfaOptions) {
    this.options = options;
    this.failures = new FailureStore(options.db, options.secrets);
  }

  status(userId: string): MfaStatus {
    const row = this.options.db.get<{ totp_enabled_at: number | null }>('SELECT totp_enabled_at FROM users WHERE id = ?', userId);
    const left = this.options.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM mfa_recovery_codes WHERE user_id = ? AND used_at IS NULL', userId)?.n ?? 0;
    return { enabled: row?.totp_enabled_at !== null && row?.totp_enabled_at !== undefined, enabledAt: row?.totp_enabled_at ?? null, recoveryCodesLeft: left };
  }

  enabledFor(userId: string): boolean {
    return this.status(userId).enabled;
  }

  /** A new seed waiting for its first code. The password was checked by the caller. */
  setup(userId: string, email: string): { secret: string; otpauthUri: string } {
    if (this.enabledFor(userId)) throw new AppError(ErrorCodes.INVALID_REQUEST, 'Двухфакторный вход уже включён', 409);
    const secret = newTotpSecret();
    this.options.db.run('UPDATE users SET totp_pending = ? WHERE id = ?', this.options.secrets.seal(SEAL_PURPOSE, secret), userId);
    return { secret, otpauthUri: otpauthUri(secret, email) };
  }

  /** The first correct code from the app switches the second factor on; recovery codes are returned once. */
  enable(userId: string, code: string, ip: string | null): { recoveryCodes: string[] } {
    const { db, secrets, clock } = this.options;
    const row = db.get<{ totp_pending: string | null; totp_enabled_at: number | null }>('SELECT totp_pending, totp_enabled_at FROM users WHERE id = ?', userId);
    if (row?.totp_enabled_at !== null && row?.totp_enabled_at !== undefined) throw new AppError(ErrorCodes.INVALID_REQUEST, 'Двухфакторный вход уже включён', 409);
    const secret = row?.totp_pending === null || row?.totp_pending === undefined ? null : secrets.open(SEAL_PURPOSE, row.totp_pending);
    if (secret === null) throw new AppError(ErrorCodes.INVALID_REQUEST, 'Сначала начните подключение: POST /v1/me/mfa/setup', 400);
    this.guard(userId, ip);
    const step = matchTotp(secret, code, clock.now());
    if (step === null) return this.fail(userId, ip, 'Код не подошёл. Проверьте время на телефоне и введите новый код.');
    const codes = Array.from({ length: RECOVERY_CODES }, recoveryCode);
    db.transaction(() => {
      // Changing the factor never elevates an existing bearer token. Require fresh strong sign-in.
      db.run('UPDATE sessions SET second_factor = NULL WHERE user_id = ?', userId);
      db.run('UPDATE users SET totp_secret = totp_pending, totp_pending = NULL, totp_enabled_at = ?, totp_last_step = ? WHERE id = ?', clock.now(), step, userId);
      db.run('DELETE FROM mfa_recovery_codes WHERE user_id = ?', userId);
      for (const c of codes) db.run('INSERT INTO mfa_recovery_codes (user_id, code_hash) VALUES (?, ?)', userId, secrets.hash('mfa-recovery', c));
    });
    this.failures.clear('mfa', userId);
    this.options.audit('auth.mfa_enabled', { userId, ip });
    return { recoveryCodes: codes };
  }

  /** Switches it off; the caller checked the password, this checks a current code (or a recovery code). */
  disable(userId: string, code: string, ip: string | null): void {
    if (!this.enabledFor(userId)) throw new AppError(ErrorCodes.INVALID_REQUEST, 'Двухфакторный вход не включён', 409);
    this.verify(userId, code, ip);
    this.options.db.transaction(() => {
      // Changing the factor never elevates an existing bearer token. Require fresh strong sign-in.
      this.options.db.run('UPDATE sessions SET second_factor = NULL WHERE user_id = ?', userId);
      this.options.db.run('UPDATE users SET totp_secret = NULL, totp_pending = NULL, totp_enabled_at = NULL, totp_last_step = 0 WHERE id = ?', userId);
      this.options.db.run('DELETE FROM mfa_recovery_codes WHERE user_id = ?', userId);
      this.options.db.run('DELETE FROM mfa_challenges WHERE user_id = ?', userId);
    });
    this.options.audit('auth.mfa_disabled', { userId, ip });
  }

  /** After a correct password: the token for the second request. Only its hash is stored. */
  challenge(userId: string, client: string, ip: string | null): { challenge: string; expiresAt: number } {
    const { db, clock, secrets } = this.options;
    const now = clock.now();
    const token = `vxm_${randomBytes(24).toString('base64url')}`;
    db.run('DELETE FROM mfa_challenges WHERE expires_at <= ?', now);
    db.run('INSERT INTO mfa_challenges (challenge_hash, user_id, client, expires_at) VALUES (?, ?, ?, ?)', secrets.hash('mfa-challenge', token), userId, client.slice(0, 80), now + CHALLENGE_TTL_MS);
    this.options.audit('auth.mfa_challenge', { userId, ip });
    return { challenge: token, expiresAt: now + CHALLENGE_TTL_MS };
  }

  /** Finishes a sign-in: the user and client the challenge was issued for. Consumes the challenge on success. */
  complete(challenge: string, code: string, ip: string | null): { userId: string; client: string; method: 'totp' | 'recovery' } {
    let method: 'totp' | 'recovery' = 'totp';
    const done = this.consume(challenge, (userId) => {
      method = this.verify(userId, code, ip);
    });
    return { ...done, method };
  }

  /** Passkeys: the account a live sign-in challenge belongs to (nothing is consumed or counted), or null. */
  pending(challenge: string): { userId: string } | null {
    const { db, clock, secrets } = this.options;
    const row = db.get<{ user_id: string; expires_at: number; attempts: number }>('SELECT user_id, expires_at, attempts FROM mfa_challenges WHERE challenge_hash = ?', secrets.hash('mfa-challenge', challenge));
    return row === undefined || row.expires_at <= clock.now() || row.attempts >= CHALLENGE_ATTEMPTS ? null : { userId: row.user_id };
  }

  /**
   * Passkeys: finishes the second step with a passkey instead of a code. The same challenge, expiry,
   * attempt limit, per-account lockout and audit events apply; `verified` performs the WebAuthn checks
   * and returns false (or throws) when they fail.
   */
  completeWith(challenge: string, ip: string | null, verified: (userId: string) => boolean): { userId: string; client: string } {
    return this.consume(challenge, (userId) => {
      this.guard(userId, ip);
      let passed = false;
      try {
        passed = verified(userId);
      } catch {
        passed = false;
      }
      if (!passed) this.fail(userId, ip, 'Ключ доступа не подошёл.');
      this.failures.clear('mfa', userId);
    });
  }

  private consume(challenge: string, check: (userId: string) => void): { userId: string; client: string } {
    const { db, clock, secrets } = this.options;
    const hash = secrets.hash('mfa-challenge', challenge);
    const row = db.get<{ user_id: string; client: string; expires_at: number; attempts: number }>('SELECT user_id, client, expires_at, attempts FROM mfa_challenges WHERE challenge_hash = ?', hash);
    if (row === undefined || row.expires_at <= clock.now() || row.attempts >= CHALLENGE_ATTEMPTS) {
      if (row !== undefined) db.run('DELETE FROM mfa_challenges WHERE challenge_hash = ?', hash);
      throw new AppError(ErrorCodes.MFA_INVALID, 'Время на ввод кода истекло. Войдите снова.', 401, { restart: true });
    }
    db.run('UPDATE mfa_challenges SET attempts = attempts + 1 WHERE challenge_hash = ?', hash);
    check(row.user_id);
    db.run('DELETE FROM mfa_challenges WHERE challenge_hash = ?', hash);
    return { userId: row.user_id, client: row.client };
  }

  /** A current TOTP code (not used before) or an unused recovery code. */
  private verify(userId: string, code: string, ip: string | null): 'totp' | 'recovery' {
    const { db, secrets, clock } = this.options;
    this.guard(userId, ip);
    const clean = code.trim().toLowerCase().replace(/\s/g, '');
    if (/^[a-z0-9]{4}-[a-z0-9]{4}$/.test(clean)) {
      const hit = db.run('UPDATE mfa_recovery_codes SET used_at = ? WHERE user_id = ? AND code_hash = ? AND used_at IS NULL', clock.now(), userId, secrets.hash('mfa-recovery', clean));
      if (hit.changes === 1) {
        this.failures.clear('mfa', userId);
        this.options.audit('auth.mfa_recovery_used', { userId, ip });
        return 'recovery';
      }
      this.fail(userId, ip, 'Код восстановления не подошёл или уже использован.');
    }
    const row = db.get<{ totp_secret: string | null; totp_last_step: number }>('SELECT totp_secret, totp_last_step FROM users WHERE id = ?', userId);
    const secret = row?.totp_secret === null || row?.totp_secret === undefined ? null : secrets.open(SEAL_PURPOSE, row.totp_secret);
    if (secret === null) throw new AppError(ErrorCodes.MFA_INVALID, 'Двухфакторный вход не настроен', 401);
    const step = matchTotp(secret, clean, clock.now());
    if (step === null || step <= Number(row?.totp_last_step ?? 0)) this.fail(userId, ip, step === null ? 'Неверный код.' : 'Этот код уже использован. Дождитесь следующего.');
    db.run('UPDATE users SET totp_last_step = ? WHERE id = ? AND totp_last_step < ?', step, userId, step);
    this.failures.clear('mfa', userId);
    return 'totp';
  }

  private guard(userId: string, ip: string | null): void {
    const now = this.options.clock.now();
    const lockedUntil = this.failures.lockedUntil('mfa', userId, now);
    if (lockedUntil > now) {
      this.options.audit('auth.mfa_locked', { userId, ip });
      throw new AppError(ErrorCodes.RATE_LIMITED, 'Слишком много неверных кодов. Попробуйте позже.', 429, { retryAfterMs: lockedUntil - now });
    }
  }

  private fail(userId: string, ip: string | null, message: string): never {
    this.failures.bump('mfa', userId, this.options.maxFailures, this.options.clock.now(), this.options.lockoutMs);
    this.options.audit('auth.mfa_failed', { userId, ip });
    throw new AppError(ErrorCodes.MFA_INVALID, message, 401);
  }
}
