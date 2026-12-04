/**
 * Passkeys (WebAuthn) — storage, challenges and the three ceremonies:
 *
 *   register   signed in + password re-checked by the caller → creation options → the browser's
 *              attestation is verified and the credential stored (audit + sign-in notice)
 *   mfa        after a correct password (MFA_REQUIRED): a passkey of THAT account instead of a code
 *   login      without a password: a discoverable passkey with user verification (always required)
 *
 * Challenges: 32 random bytes, stored only as a keyed hash, bound to the ceremony type and — for
 * register — to the account and the session, for mfa to the account and the MFA challenge. Deleted
 * when used, whether the ceremony then succeeds or not (single use), and expire after CHALLENGE_TTL_MS.
 *
 * The cryptographic checks live in webauthn.ts; what is and is not verified is listed there and in
 * docs/security/PASSKEYS.md.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { Clock } from '../../common/clock.ts';
import { AppError, ErrorCodes } from '../../common/errors.ts';
import type { Database } from '../../db/database.ts';
import type { AuditEvent } from '../audit-log.ts';
import type { ServerSecrets } from '../server-secrets.ts';
import { COSE_ES256, COSE_RS256 } from './cose.ts';
import type { PasskeyConfig } from './passkey-config.ts';
import type { AssertionInput, RegistrationInput, RelyingParty, WebAuthnFailure } from './webauthn.ts';
import { counterRegressed, fromB64u, peekChallenge, verifyAssertion, verifyRegistration, WebAuthnError } from './webauthn.ts';

export const CHALLENGE_TTL_MS = 3 * 60_000;
export const MAX_PASSKEYS_PER_USER = 10;
/** Unauthenticated sign-in challenges kept at most (oldest dropped): a flood can not fill the disk. */
const MAX_OPEN_LOGIN_CHALLENGES = 10_000;
const TIMEOUT_MS = 120_000;
const TRANSPORTS = new Set(['usb', 'nfc', 'ble', 'internal', 'hybrid', 'smart-card']);

type Ceremony = 'register' | 'login' | 'mfa';

export interface PasskeyView {
  readonly id: string;
  readonly name: string;
  readonly createdAt: number;
  readonly lastUsedAt: number | null;
  readonly transports: readonly string[];
  readonly backupEligible: boolean;
  /** The signature counter went backwards (possible copy of the key): it is no longer accepted. */
  readonly blocked: boolean;
}

/** PublicKeyCredentialCreationOptions with binary fields as base64url (the website converts them). */
export interface CreationOptionsJson {
  readonly challenge: string;
  readonly rp: { readonly id: string; readonly name: string };
  readonly user: { readonly id: string; readonly name: string; readonly displayName: string };
  readonly pubKeyCredParams: ReadonlyArray<{ readonly type: 'public-key'; readonly alg: number }>;
  readonly timeout: number;
  readonly attestation: 'none';
  readonly authenticatorSelection: { readonly residentKey: 'required'; readonly requireResidentKey: true; readonly userVerification: 'required' | 'preferred' };
  readonly excludeCredentials: ReadonlyArray<{ readonly type: 'public-key'; readonly id: string; readonly transports?: readonly string[] }>;
}

export interface RequestOptionsJson {
  readonly challenge: string;
  readonly rpId: string;
  readonly timeout: number;
  readonly userVerification: 'required' | 'preferred';
  readonly allowCredentials: ReadonlyArray<{ readonly type: 'public-key'; readonly id: string; readonly transports?: readonly string[] }>;
}

export interface PasskeyServiceOptions {
  readonly db: Database;
  readonly clock: Clock;
  readonly secrets: ServerSecrets;
  readonly config: PasskeyConfig;
  readonly audit: (event: AuditEvent, context: { userId?: string; ip?: string | null; details?: Record<string, string | number | boolean | null> }) => void;
}

interface CredentialRow {
  id: string;
  user_id: string;
  credential_id: string;
  public_key: string;
  alg: number;
  sign_count: number;
  transports: string;
  name: string;
  backup_eligible: number;
  created_at: number;
  last_used_at: number | null;
  counter_regressed_at: number | null;
}

function parseTransports(text: string): string[] {
  try {
    const value = JSON.parse(text) as unknown;
    return Array.isArray(value) ? value.filter((t): t is string => typeof t === 'string' && TRANSPORTS.has(t)) : [];
  } catch {
    return [];
  }
}

function cleanName(name: string | undefined, fallback: string): string {
  // Control and bidi characters out; the name is shown in the account's own list only.
  const clean = (name ?? '').replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 40);
  return clean === '' ? fallback : clean;
}

export class PasskeyService {
  private readonly options: PasskeyServiceOptions;

  constructor(options: PasskeyServiceOptions) {
    this.options = options;
  }

  get enabled(): boolean {
    return this.options.config.enabled;
  }

  private get rp(): RelyingParty {
    const { rpId, origins, requireUserVerification } = this.options.config;
    return { rpId, origins, requireUserVerification };
  }

  private requireEnabled(): void {
    if (!this.enabled) throw new AppError(ErrorCodes.FEATURE_DISABLED, 'Ключи доступа на этом сервере выключены', 404);
  }

  // ---------------------------------------------------------------- the account's own list

  list(userId: string): PasskeyView[] {
    return this.options.db
      .all<CredentialRow>('SELECT * FROM webauthn_credentials WHERE user_id = ? ORDER BY created_at, id', userId)
      .map((row) => ({
        id: row.id,
        name: row.name,
        createdAt: Number(row.created_at),
        lastUsedAt: row.last_used_at === null ? null : Number(row.last_used_at),
        transports: parseTransports(row.transports),
        backupEligible: Number(row.backup_eligible) === 1,
        blocked: row.counter_regressed_at !== null,
      }));
  }

  /** An account has a passkey that can still be used (for the MFA_REQUIRED hint). */
  hasUsable(userId: string): boolean {
    if (!this.enabled) return false;
    return Number(this.options.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM webauthn_credentials WHERE user_id = ? AND counter_regressed_at IS NULL', userId)?.n ?? 0) > 0;
  }

  /** Renames one of the account's OWN passkeys; another account's id is «not found». */
  rename(userId: string, id: string, name: string, ip: string | null): PasskeyView {
    const changed = this.options.db.run('UPDATE webauthn_credentials SET name = ? WHERE id = ? AND user_id = ?', cleanName(name, 'Ключ доступа'), id, userId).changes;
    if (changed !== 1) throw new AppError(ErrorCodes.NOT_FOUND, 'Ключ доступа не найден', 404);
    this.options.audit('auth.passkey_renamed', { userId, ip });
    const view = this.list(userId).find((p) => p.id === id);
    if (view === undefined) throw new AppError(ErrorCodes.NOT_FOUND, 'Ключ доступа не найден', 404);
    return view;
  }

  /** Deletes one of the account's OWN passkeys. The caller re-checked the password. */
  remove(userId: string, id: string, ip: string | null): void {
    const { db } = this.options;
    db.transaction(() => {
      const changed = db.run('DELETE FROM webauthn_credentials WHERE id = ? AND user_id = ?', id, userId).changes;
      if (changed !== 1) throw new AppError(ErrorCodes.NOT_FOUND, 'Ключ доступа не найден', 404);
      this.clearPasskeyAssurance(userId);
    });
    this.options.audit('auth.passkey_removed', { userId, ip });
  }

  private clearPasskeyAssurance(userId: string): void {
    // The session stores only the factor kind, so invalidate the passkey proof for this account.
    this.options.db.run("UPDATE sessions SET second_factor = NULL WHERE user_id = ? AND second_factor = 'passkey'", userId);
  }

  // ---------------------------------------------------------------- challenges

  private newChallenge(ceremony: Ceremony, binding: { userId?: string; sessionId?: string; boundTo?: string }): string {
    const { db, clock, secrets } = this.options;
    const now = clock.now();
    const challenge = randomBytes(32).toString('base64url');
    db.transaction(() => {
      db.run('DELETE FROM webauthn_challenges WHERE expires_at <= ?', now);
      if (ceremony === 'login') {
        const open = Number(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM webauthn_challenges WHERE ceremony = 'login'")?.n ?? 0);
        if (open >= MAX_OPEN_LOGIN_CHALLENGES) {
          db.run("DELETE FROM webauthn_challenges WHERE challenge_hash IN (SELECT challenge_hash FROM webauthn_challenges WHERE ceremony = 'login' ORDER BY expires_at LIMIT ?)", open - MAX_OPEN_LOGIN_CHALLENGES + 1);
        }
      }
      db.run(
        'INSERT INTO webauthn_challenges (challenge_hash, ceremony, user_id, session_id, bound_to, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
        secrets.hash('webauthn-challenge', challenge),
        ceremony,
        binding.userId ?? null,
        binding.sessionId ?? null,
        binding.boundTo ?? null,
        now + CHALLENGE_TTL_MS,
      );
    });
    return challenge;
  }

  /**
   * Takes the challenge the browser signed out of the store (single use: deleted whatever happens next)
   * and checks that it was issued for this ceremony and binding and has not expired.
   */
  private takeChallenge(clientDataJSON: string, ceremony: Ceremony, binding: { userId?: string; sessionId?: string; boundTo?: string }): string {
    const { db, clock, secrets } = this.options;
    let raw: Buffer;
    try {
      raw = fromB64u(clientDataJSON, 'client_data');
    } catch {
      throw new WebAuthnError('client_data', 'clientDataJSON is not base64url');
    }
    const challenge = peekChallenge(raw);
    if (challenge === null) throw new WebAuthnError('challenge', 'no challenge');
    const hash = secrets.hash('webauthn-challenge', challenge);
    const row = db.get<{ ceremony: string; user_id: string | null; session_id: string | null; bound_to: string | null; expires_at: number }>(
      `DELETE FROM webauthn_challenges WHERE challenge_hash = ?
       RETURNING ceremony, user_id, session_id, bound_to, expires_at`,
      hash,
    );
    if (row === undefined) throw new WebAuthnError('challenge', 'unknown or already used challenge');
    const matches =
      row.ceremony === ceremony &&
      Number(row.expires_at) > clock.now() &&
      (binding.userId === undefined || row.user_id === binding.userId) &&
      (binding.sessionId === undefined || row.session_id === binding.sessionId) &&
      (binding.boundTo === undefined || row.bound_to === binding.boundTo);
    if (!matches) throw new WebAuthnError('challenge', 'challenge expired or issued for something else');
    return challenge;
  }

  private userHandle(userId: string): string {
    const { db } = this.options;
    const existing = db.get<{ handle: string }>('SELECT handle FROM webauthn_user_handles WHERE user_id = ?', userId);
    if (existing !== undefined) return existing.handle;
    const handle = randomBytes(32).toString('base64url');
    db.run('INSERT INTO webauthn_user_handles (user_id, handle) VALUES (?, ?) ON CONFLICT(user_id) DO NOTHING', userId, handle);
    return db.get<{ handle: string }>('SELECT handle FROM webauthn_user_handles WHERE user_id = ?', userId)?.handle ?? handle;
  }

  private descriptors(userId: string): Array<{ type: 'public-key'; id: string; transports?: string[] }> {
    return this.options.db
      .all<{ credential_id: string; transports: string }>('SELECT credential_id, transports FROM webauthn_credentials WHERE user_id = ? AND counter_regressed_at IS NULL ORDER BY created_at', userId)
      .map((row) => {
        const transports = parseTransports(row.transports);
        return { type: 'public-key' as const, id: row.credential_id, ...(transports.length > 0 ? { transports } : {}) };
      });
  }

  private refuse(reason: WebAuthnFailure | 'unknown_credential' | 'blocked' | 'counter', ceremony: Ceremony, userId: string | undefined, ip: string | null): void {
    this.options.audit('auth.passkey_failed', { ...(userId !== undefined ? { userId } : {}), ip, details: { reason, ceremony } });
  }

  // ---------------------------------------------------------------- register

  /** Creation options for a new passkey. The caller checked the session and re-checked the password. */
  registrationOptions(userId: string, sessionId: string, user: { email: string; displayName: string }): CreationOptionsJson {
    this.requireEnabled();
    const count = Number(this.options.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM webauthn_credentials WHERE user_id = ?', userId)?.n ?? 0);
    if (count >= MAX_PASSKEYS_PER_USER) throw new AppError(ErrorCodes.LIMIT_REACHED, `Можно добавить не больше ${MAX_PASSKEYS_PER_USER} ключей доступа`, 409);
    const { rpId, rpName, requireUserVerification } = this.options.config;
    return {
      challenge: this.newChallenge('register', { userId, sessionId }),
      rp: { id: rpId, name: rpName },
      user: { id: this.userHandle(userId), name: user.email, displayName: user.displayName },
      pubKeyCredParams: [
        { type: 'public-key', alg: COSE_ES256 },
        { type: 'public-key', alg: COSE_RS256 },
      ],
      timeout: TIMEOUT_MS,
      attestation: 'none',
      authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: requireUserVerification ? 'required' : 'preferred' },
      excludeCredentials: this.descriptors(userId),
    };
  }

  /** Verifies the browser's answer to registrationOptions and stores the credential. */
  register(userId: string, sessionId: string, input: RegistrationInput & { transports?: readonly string[]; name?: string }, ip: string | null): PasskeyView {
    this.requireEnabled();
    const { db, clock } = this.options;
    let verified;
    try {
      const challenge = this.takeChallenge(input.clientDataJSON, 'register', { userId, sessionId });
      verified = verifyRegistration(input, challenge, this.rp);
    } catch (error) {
      if (!(error instanceof WebAuthnError)) throw error;
      this.refuse(error.reason, 'register', userId, ip);
      throw new AppError(ErrorCodes.INVALID_REQUEST, 'Ключ доступа не удалось проверить. Попробуйте ещё раз.', 400, { reason: error.reason });
    }
    const id = `pk_${randomUUID()}`;
    const transports = (input.transports ?? []).filter((t) => TRANSPORTS.has(t)).slice(0, 6);
    const count = Number(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM webauthn_credentials WHERE user_id = ?', userId)?.n ?? 0);
    const name = cleanName(input.name, `Ключ доступа ${count + 1}`);
    try {
      db.run(
        'INSERT INTO webauthn_credentials (id, user_id, credential_id, public_key, alg, sign_count, transports, name, attestation_format, aaguid, backup_eligible, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        id,
        userId,
        verified.credentialId,
        verified.spki.toString('base64url'),
        verified.alg,
        verified.signCount,
        JSON.stringify(transports),
        name,
        verified.attestationFormat,
        verified.aaguid,
        verified.backupEligible ? 1 : 0,
        clock.now(),
      );
    } catch (error) {
      if (error instanceof Error && /UNIQUE constraint failed: webauthn_credentials\.credential_id/.test(error.message)) {
        this.refuse('credential_id', 'register', userId, ip);
        throw new AppError(ErrorCodes.INVALID_REQUEST, 'Этот ключ доступа уже добавлен', 409);
      }
      throw error;
    }
    this.options.audit('auth.passkey_added', { userId, ip, details: { format: verified.attestationFormat, alg: verified.alg } });
    const view = this.list(userId).find((p) => p.id === id);
    if (view === undefined) throw new AppError(ErrorCodes.INTERNAL_ERROR, 'Internal error', 500);
    return view;
  }

  // ---------------------------------------------------------------- sign-in

  /** Options for a sign-in without a password: any discoverable passkey of this site. */
  loginOptions(): RequestOptionsJson {
    this.requireEnabled();
    return { challenge: this.newChallenge('login', {}), rpId: this.options.config.rpId, timeout: TIMEOUT_MS, userVerification: 'required', allowCredentials: [] };
  }

  /** Options for the second step: only the passkeys of the account the MFA challenge belongs to. */
  mfaOptions(userId: string, mfaChallenge: string): RequestOptionsJson {
    this.requireEnabled();
    const allow = this.descriptors(userId);
    if (allow.length === 0) throw new AppError(ErrorCodes.NOT_FOUND, 'У аккаунта нет ключей доступа', 404);
    const { rpId, requireUserVerification } = this.options.config;
    return {
      challenge: this.newChallenge('mfa', { userId, boundTo: this.options.secrets.hash('webauthn-mfa', mfaChallenge) }),
      rpId,
      timeout: TIMEOUT_MS,
      userVerification: requireUserVerification ? 'required' : 'preferred',
      allowCredentials: allow,
    };
  }

  /** Second step: true when the assertion is valid for a passkey of `userId` and this MFA challenge. Never throws for a bad assertion. */
  verifyMfa(userId: string, mfaChallenge: string, input: AssertionInput, ip: string | null): boolean {
    if (!this.enabled) return false;
    try {
      const challenge = this.takeChallenge(input.clientDataJSON, 'mfa', { userId, boundTo: this.options.secrets.hash('webauthn-mfa', mfaChallenge) });
      return this.checkAssertion(input, challenge, 'mfa', this.options.config.requireUserVerification, userId, ip) !== null;
    } catch (error) {
      if (!(error instanceof WebAuthnError)) throw error;
      this.refuse(error.reason, 'mfa', userId, ip);
      return false;
    }
  }

  /** Sign-in without a password: the account of a valid assertion WITH user verification. */
  verifyLogin(input: AssertionInput, ip: string | null): { userId: string } {
    this.requireEnabled();
    try {
      const challenge = this.takeChallenge(input.clientDataJSON, 'login', {});
      const userId = this.checkAssertion(input, challenge, 'login', true, undefined, ip);
      if (userId !== null) return { userId };
    } catch (error) {
      if (!(error instanceof WebAuthnError)) throw error;
      this.refuse(error.reason, 'login', undefined, ip);
    }
    throw new AppError(ErrorCodes.INVALID_CREDENTIALS, 'Не удалось войти с ключом доступа', 401);
  }

  /**
   * The assertion against the stored credential. Returns the owner, or null after recording why not.
   * `owner` restricts the credential to one account (the second step).
   */
  private checkAssertion(input: AssertionInput, challenge: string, ceremony: Ceremony, requireUv: boolean, owner: string | undefined, ip: string | null): string | null {
    const { db, clock } = this.options;
    const row = db.get<CredentialRow & { handle: string | null }>(
      'SELECT c.*, h.handle AS handle FROM webauthn_credentials c LEFT JOIN webauthn_user_handles h ON h.user_id = c.user_id WHERE c.credential_id = ?',
      input.id,
    );
    if (row === undefined || (owner !== undefined && row.user_id !== owner) || row.handle === null) {
      this.refuse('unknown_credential', ceremony, owner, ip);
      return null;
    }
    if (row.counter_regressed_at !== null) {
      this.refuse('blocked', ceremony, row.user_id, ip);
      return null;
    }
    const result = verifyAssertion(input, challenge, { credentialId: row.credential_id, alg: Number(row.alg), spki: Buffer.from(row.public_key, 'base64url'), userHandle: row.handle }, this.rp, requireUv);
    if (counterRegressed(Number(row.sign_count), result.signCount)) {
      db.transaction(() => {
        db.run('UPDATE webauthn_credentials SET counter_regressed_at = ? WHERE id = ?', clock.now(), row.id);
        this.clearPasskeyAssurance(row.user_id);
      });
      this.options.audit('auth.passkey_counter_regression', { userId: row.user_id, ip, details: { stored: Number(row.sign_count), received: result.signCount } });
      return null;
    }
    db.run('UPDATE webauthn_credentials SET sign_count = ?, last_used_at = ? WHERE id = ?', result.signCount, clock.now(), row.id);
    this.options.audit('auth.passkey_login', { userId: row.user_id, ip, details: { ceremony, uv: result.userVerified } });
    return row.user_id;
  }

  /** Drops expired challenges. Called from a timer. */
  purge(): number {
    return this.options.db.run('DELETE FROM webauthn_challenges WHERE expires_at <= ?', this.options.clock.now()).changes;
  }
}
