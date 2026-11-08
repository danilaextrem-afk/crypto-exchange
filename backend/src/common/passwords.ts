import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

/**
 * Password hashing with scrypt (memory-hard, built into Node). Stored format:
 *   scrypt$<log2N>$<r>$<p>$<salt base64url>$<hash base64url>
 * The parameters live in the hash, so the cost can be raised later without breaking old hashes
 * (`needsRehash` tells the login flow when to upgrade). Passwords are never stored or logged.
 */
const KEY_LENGTH = 64;
const SALT_BYTES = 16;
const R = 8;
const P = 1;

function derive(password: string, salt: Buffer, logN: number, r: number, p: number): Promise<Buffer> {
  const N = 2 ** logN;
  return new Promise((resolve, reject) => {
    scrypt(password.normalize('NFKC'), salt, KEY_LENGTH, { N, r, p, maxmem: 256 * N * r + 1024 * 1024 }, (error, key) => {
      if (error !== null) reject(error);
      else resolve(key);
    });
  });
}

export async function hashPassword(password: string, logN: number): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const key = await derive(password, salt, logN, R, P);
  return `scrypt$${logN}$${R}$${P}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

interface Parsed {
  readonly logN: number;
  readonly r: number;
  readonly p: number;
  readonly salt: Buffer;
  readonly key: Buffer;
}

function parse(stored: string): Parsed | null {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return null;
  const [logN, r, p] = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
  if (![logN, r, p].every((n) => Number.isInteger(n) && n > 0) || logN > 22 || r > 32 || p > 16) return null;
  const salt = Buffer.from(parts[4] ?? '', 'base64url');
  const key = Buffer.from(parts[5] ?? '', 'base64url');
  if (salt.length < 8 || key.length !== KEY_LENGTH) return null;
  return { logN, r, p, salt, key };
}

/** Constant-time comparison. A malformed stored hash never matches. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parsed = parse(stored);
  if (parsed === null) return false;
  const key = await derive(password, parsed.salt, parsed.logN, parsed.r, parsed.p);
  return key.length === parsed.key.length && timingSafeEqual(key, parsed.key);
}

export function needsRehash(stored: string, logN: number): boolean {
  const parsed = parse(stored);
  return parsed === null || parsed.logN < logN || parsed.r !== R || parsed.p !== P;
}

/** Same cost as a real verification, used when the e-mail is unknown so timing reveals nothing. */
export async function burnVerification(password: string, logN: number): Promise<void> {
  await derive(password, Buffer.alloc(SALT_BYTES), logN, R, P);
}

/** Rules shown to the user. Length matters most; the letter+digit rule blocks the weakest choices. */
export function passwordProblem(password: string, email: string): string | null {
  const length = [...password].length;
  if (length < 8) return 'Пароль должен быть не короче 8 символов';
  if (length > 128) return 'Пароль должен быть не длиннее 128 символов';
  if (!/\p{L}/u.test(password) || !/\p{N}/u.test(password)) return 'Пароль должен содержать хотя бы одну букву и одну цифру';
  if (password.trim().toLowerCase() === email.trim().toLowerCase()) return 'Пароль не должен совпадать с почтой';
  return null;
}
