import { createHash } from 'node:crypto';
import type { Database } from '../db/database.ts';
import type { ServerSecrets } from './server-secrets.ts';

/** Kinds of counters. Each has its own namespace, so a failed login never counts as a failed password check. */
export type FailureScope = 'login-pair' | 'login-email' | 'reauth' | 'mfa';

/** Upper bound on remembered counters (memory and disk safety); the oldest are dropped first. */
const MAX_RECORDS = 100_000;
/** Every this many new records the table size is checked. */
const SIZE_CHECK_EVERY = 500;

/**
 * Counters of failed secret checks with a temporary lockout (Phase 10). Kept in the database, so a
 * restart of the server (or the sleeping/waking of a free hosting instance) does not hand an
 * attacker a fresh set of attempts. Keys are hashed (keyed hash when SERVER_SECRET/secrets are
 * available): the table holds neither e-mail addresses nor IP addresses.
 */
export class FailureStore {
  private readonly db: Database;
  private readonly secrets: ServerSecrets | null;
  private inserted = 0;

  constructor(db: Database, secrets: ServerSecrets | null) {
    this.db = db;
    this.secrets = secrets;
  }

  private hash(scope: FailureScope, key: string): string {
    return this.secrets !== null ? this.secrets.hash(`failure-${scope}`, key) : createHash('sha256').update(`${scope}\u0000${key}`, 'utf8').digest('hex');
  }

  /** End of the current lockout (ms since epoch), or 0 when not locked. */
  lockedUntil(scope: FailureScope, key: string, now: number): number {
    const row = this.db.get<{ locked_until: number }>('SELECT locked_until FROM auth_failures WHERE scope = ? AND key_hash = ?', scope, this.hash(scope, key));
    const until = row === undefined ? 0 : Number(row.locked_until);
    return until > now ? until : 0;
  }

  /** Counts one failure. `threshold` failures inside `windowMs` lock the key for `windowMs`. Returns the new count. */
  bump(scope: FailureScope, key: string, threshold: number, now: number, windowMs: number): number {
    const keyHash = this.hash(scope, key);
    return this.db.transaction(() => {
      const row = this.db.get<{ count: number; first_at: number }>('SELECT count, first_at FROM auth_failures WHERE scope = ? AND key_hash = ?', scope, keyHash);
      const fresh = row === undefined || now - Number(row.first_at) > windowMs;
      const count = fresh ? 1 : Number(row.count) + 1;
      const firstAt = fresh ? now : Number(row.first_at);
      const lockedUntil = count >= threshold ? now + windowMs : 0;
      this.db.run(
        'INSERT INTO auth_failures (scope, key_hash, count, first_at, locked_until) VALUES (?, ?, ?, ?, ?) ' +
          'ON CONFLICT(scope, key_hash) DO UPDATE SET count = excluded.count, first_at = excluded.first_at, locked_until = excluded.locked_until',
        scope,
        keyHash,
        count,
        firstAt,
        lockedUntil,
      );
      if (row === undefined && ++this.inserted % SIZE_CHECK_EVERY === 0) this.trim();
      return count;
    });
  }

  clear(scope: FailureScope, key: string): void {
    this.db.run('DELETE FROM auth_failures WHERE scope = ? AND key_hash = ?', scope, this.hash(scope, key));
  }

  /** Drops counters whose window and lockout are over. */
  purge(now: number, windowMs: number): number {
    return this.db.run('DELETE FROM auth_failures WHERE locked_until <= ? AND first_at < ?', now, now - windowMs).changes;
  }

  size(): number {
    return Number(this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM auth_failures')?.n ?? 0);
  }

  private trim(): void {
    const excess = this.size() - MAX_RECORDS;
    if (excess > 0) this.db.run('DELETE FROM auth_failures WHERE rowid IN (SELECT rowid FROM auth_failures ORDER BY first_at ASC LIMIT ?)', excess);
  }
}
