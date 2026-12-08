import { chmodSync, closeSync, existsSync, fsyncSync, linkSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { sha256Snapshot } from './backup-fingerprint.ts';
import { requireStandaloneSpotBackup, verifySpotBackupSchema } from './spot-restore-schema.ts';

/**
 * Database backups (Phase 6). SQLite's online backup API copies a CONSISTENT snapshot while the
 * server keeps running (WAL mode: readers and writers are not blocked). Every copy is checked
 * before it counts: integrity_check = ok, the migrations table is present, row counts are read.
 * A copy that fails the check is deleted, never kept as a "backup".
 */
export interface BackupReport {
  readonly file: string;
  readonly bytes: number;
  readonly integrity: 'ok';
  readonly schemaVersion: number;
  readonly users: number;
  readonly orders: number;
  readonly createdAt: string;
  readonly sha256?: string;
  /** Older backups removed by rotation. */
  readonly removed: string[];
}

export interface VerifyReport {
  readonly integrity: 'ok';
  readonly schemaVersion: number;
  readonly users: number;
  readonly orders: number;
}

export const BACKUP_NAME = /^veltrix-\d{8}-\d{6}\.db$/;

function stamp(date: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}-${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}`;
}

/** Opens a database file read-only and checks it is a whole, usable VeltriX database. */
export function verifyBackup(file: string, options: { requireSpot?: boolean } = {}): VerifyReport {
  if (!existsSync(file)) throw new Error(`no such file: ${file}`);
  if (options.requireSpot) requireStandaloneSpotBackup(file);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const integrity = db.prepare('PRAGMA integrity_check').all() as Array<{ integrity_check: string }>;
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== 'ok') throw new Error(`integrity_check failed: ${JSON.stringify(integrity.slice(0, 3))}`);
    const version = db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number | null } | undefined;
    if (version?.v === null || version?.v === undefined) throw new Error('not a VeltriX database: no applied migrations');
    const count = (table: string) => Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
    const report = { integrity: 'ok', schemaVersion: Number(version.v), users: count('users'), orders: count('demo_orders') } as const;
    if (options.requireSpot) verifySpotBackupSchema(db);
    return report;
  } finally {
    db.close();
  }
}

function syncPublicationPath(path: string, stage: string): void {
  try {
    const fd = openSync(path, 'r');
    try { fsyncSync(fd); }
    finally { closeSync(fd); }
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code ?? 'unknown';
    throw new Error(`Backup publication failed at ${stage} (${code}); rotation skipped`, { cause });
  }
}

/**
 * Copies `databasePath` to `<outDir>/veltrix-YYYYMMDD-HHMMSS.db` (UTC), verifies the copy and keeps
 * the newest `keep` backups. A private staging directory isolates concurrent writers. The verified
 * copy is linked into place without replacing an earlier backup for the same second.
 */
export async function backupDatabase(databasePath: string, outDir: string, keep = 14, now = new Date(),
  options: { includeSha256?: boolean } = {}): Promise<BackupReport> {
  if (databasePath === ':memory:') throw new Error('DATABASE_PATH=:memory: has nothing to back up');
  if (!existsSync(databasePath)) throw new Error(`database not found: ${databasePath}`);
  if (!Number.isInteger(keep) || keep < 1) throw new Error('keep must be a positive integer');
  const firstCreated = mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const target = join(outDir, `veltrix-${stamp(now)}.db`);
  if (resolve(target) === resolve(databasePath)) throw new Error('backup target equals the database');
  const staging = mkdtempSync(join(outDir, '.veltrix-backup-'));
  const temp = join(staging, 'snapshot.db');
  let report: VerifyReport;
  let sha256: string | undefined;
  try {
    const source = new DatabaseSync(databasePath, { readOnly: true });
    try {
      // Respect the same bounded lock wait as the main database during concurrent WAL access.
      source.exec('PRAGMA busy_timeout = 5000');
      await backup(source, temp);
    } finally {
      source.close();
    }
    // The copy inherits WAL mode; switch it to a single self-contained file (no -wal/-shm beside it).
    const copy = new DatabaseSync(temp);
    try {
      copy.exec('PRAGMA journal_mode = DELETE');
    } finally {
      copy.close();
    }
    report = verifyBackup(temp);
    chmodSync(temp, 0o600);
    if (options.includeSha256) {
      const fd = openSync(temp, 'r');
      try { sha256 = sha256Snapshot(fd); }
      finally { closeSync(fd); }
    }
    syncPublicationPath(temp, 'snapshot file sync');
    // Persist any directory entries made by this invocation before publishing.
    if (firstCreated) {
      const lastParent = dirname(resolve(firstCreated));
      for (let parent = dirname(resolve(outDir)); ; parent = dirname(parent)) {
        syncPublicationPath(parent, 'archive parent directory sync');
        if (parent === lastParent) break;
      }
    }
    // A clock rollback or late completion must not publish a snapshot that retention
    // immediately deletes. Check after the async copy, as close to publication as possible.
    const targetName = basename(target);
    if (readdirSync(outDir).some(name => BACKUP_NAME.test(name) && name > targetName)) {
      throw new Error('Backup timestamp predates an existing archive; nothing published or rotated');
    }
    // Staging is on the same filesystem. Unlike rename, link fails atomically on EEXIST.
    try {
      linkSync(temp, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new Error('A backup file already exists for this UTC second; retry with a later timestamp', { cause: error });
      }
      throw error;
    }
    // Keep the visible target on error: its persistence is uncertain. Do not rotate.
    syncPublicationPath(outDir, 'archive directory sync after link');
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  const backups = readdirSync(outDir)
    .filter((name) => BACKUP_NAME.test(name))
    .sort();
  const removed = backups.slice(0, Math.max(0, backups.length - keep));
  for (const name of removed) rmSync(join(outDir, name), { force: true });
  return { file: target, bytes: statSync(target).size, ...report, ...(sha256 === undefined ? {} : { sha256 }), createdAt: now.toISOString(), removed };
}

/** Restores is deliberately a manual step (stop the server, copy, start): see docs/DEPLOY.md. */
export function describeRestore(file: string, databasePath: string): string {
  return `Stop the server, then: cp ${basename(file)} ${databasePath} (in ${dirname(file)}), remove ${databasePath}-wal and ${databasePath}-shm if present, start the server.`;
}
