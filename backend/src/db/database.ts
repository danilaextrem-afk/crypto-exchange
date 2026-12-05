/**
 * SQLite access through Node's built-in `node:sqlite` (no third-party driver).
 *
 * Everything else in the backend talks to the database only through this module and the
 * repositories, so moving to PostgreSQL later means replacing this layer, not the services.
 */
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue, StatementSync } from 'node:sqlite';
import { MIGRATIONS } from './migrations.ts';

export type SqlValue = SQLInputValue;
export type Row = Record<string, SqlValue>;

export class Database {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private depth = 0;
  private savepoint = 0;
  readonly path: string;

  constructor(path: string) {
    this.path = path;
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    // Accounts, sessions and AI conversations live here: readable by the service user only.
    // (WAL and SHM files follow the process umask, which src/main.ts sets to 077.)
    if (path !== ':memory:') restrictToOwner(path);
    this.db.exec('PRAGMA foreign_keys = ON');
    this.db.exec('PRAGMA busy_timeout = 5000');
    // Deleted rows (an account, an AI dialog) are overwritten, not left behind in free pages.
    this.db.exec('PRAGMA secure_delete = ON');
    if (path !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL');
      // Financial commits must survive power loss as far as the storage stack honors fsync.
      // WAL NORMAL preserves consistency but may lose acknowledged commits after power loss.
      this.db.exec('PRAGMA synchronous = FULL');
    }
  }

  private statement(sql: string): StatementSync {
    let stmt = this.statements.get(sql);
    if (stmt === undefined) {
      stmt = this.db.prepare(sql);
      this.statements.set(sql, stmt);
    }
    return stmt;
  }

  run(sql: string, ...params: SqlValue[]): { changes: number } {
    const result = this.statement(sql).run(...params);
    return { changes: Number(result.changes) };
  }

  get<T extends object = Row>(sql: string, ...params: SqlValue[]): T | undefined {
    return this.statement(sql).get(...params) as T | undefined;
  }

  all<T extends object = Row>(sql: string, ...params: SqlValue[]): T[] {
    return this.statement(sql).all(...params) as T[];
  }

  iterate<T extends object = Row>(sql: string, ...params: SqlValue[]): IterableIterator<T> {
    return this.statement(sql).iterate(...params) as IterableIterator<T>;
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  /**
   * Runs `fn` atomically: everything is committed together or rolled back if it throws.
   * Nested calls use savepoints, so a service can call another transactional service.
   * `fn` must be synchronous: node:sqlite is synchronous, and an await inside would let other
   * requests interleave with an open transaction.
   */
  transaction<T>(fn: () => T, mode: 'immediate' | 'deferred' = 'immediate'): T {
    if (this.depth === 0) {
      this.db.exec(mode === 'deferred' ? 'BEGIN' : 'BEGIN IMMEDIATE');
      this.depth = 1;
      try {
        const result = fn();
        if (result instanceof Promise) throw new Error('transaction() callbacks must be synchronous');
        this.db.exec('COMMIT');
        return result;
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      } finally {
        this.depth = 0;
      }
    }
    const name = `sp_${++this.savepoint}`;
    this.db.exec(`SAVEPOINT ${name}`);
    this.depth += 1;
    try {
      const result = fn();
      this.db.exec(`RELEASE ${name}`);
      return result;
    } catch (error) {
      this.db.exec(`ROLLBACK TO ${name}`);
      this.db.exec(`RELEASE ${name}`);
      throw error;
    } finally {
      this.depth -= 1;
    }
  }

  close(): void {
    this.statements.clear();
    this.db.close();
  }
}

export interface MigrationResult {
  readonly applied: number[];
  readonly version: number;
}

/** Migrations whose number changed after they were first published (see migrations.ts, version 11). */
const RENUMBERED: ReadonlyArray<{ from: number; to: number; name: string }> = [
  { from: 10, to: 11, name: 'Phase 11: trading journal; percent price alerts' },
  // Free 43 before moving the legacy Spot withdrawal marker into that slot.
  { from: 43, to: 48, name: 'monotonic live release policy decisions' },
  { from: 45, to: 48, name: 'monotonic live release policy decisions' },
  { from: 46, to: 48, name: 'monotonic live release policy decisions' },
  { from: 38, to: 43, name: 'offline synthetic spot withdrawal reserves' },
];

/** Applies every migration that has not run yet, each in its own transaction. */
export function migrate(db: Database, now: () => number = Date.now): MigrationResult {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)');
  // A migration that was published under a number another branch also used keeps its name and gets a
  // new number; a database that already ran it is told so (otherwise it would run twice).
  for (const moved of RENUMBERED) {
    db.run('UPDATE OR IGNORE schema_migrations SET version = ? WHERE version = ? AND name = ?', moved.to, moved.from, moved.name);
  }
  const done = new Set(db.all<{ version: number }>('SELECT version FROM schema_migrations').map((r) => Number(r.version)));
  const applied: number[] = [];
  for (const migration of MIGRATIONS) {
    if (done.has(migration.version)) continue;
    db.transaction(() => {
      db.exec(migration.sql);
      db.run('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)', migration.version, migration.name, now());
    });
    applied.push(migration.version);
  }
  const version = MIGRATIONS.reduce((max, m) => Math.max(max, m.version), 0);
  return { applied, version };
}

export function openDatabase(path: string): Database {
  const db = new Database(path);
  migrate(db);
  return db;
}

function restrictToOwner(path: string): void {
  try {
    chmodSync(path, 0o600);
  } catch {
    // Filesystems without POSIX permissions (e.g. some mounted volumes): nothing to restrict.
  }
}
