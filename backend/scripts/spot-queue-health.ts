/**
 * Aggregate Spot queue inspection for a standalone, offline SQLite snapshot.
 * Run from backend: node --experimental-strip-types --disable-warning=ExperimentalWarning \
 *   scripts/spot-queue-health.ts --db /path/to/standalone-sandbox-backup.sqlite
 *
 * Use a SQLite backup, not a byte copy of an active WAL database. Do not pass a live
 * database. The tool does not open a service, apply migrations or use a DB environment
 * variable. Compare separate snapshots over time to investigate a suspected stall;
 * one snapshot cannot establish whether the worker is healthy or stuck.
 * Exit codes: 0 empty (or help), 1 pending work, 2 invalid arguments, 3 unavailable snapshot.
 */
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const usage = 'Usage: node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/spot-queue-health.ts --db <offline-sqlite-snapshot>';

function noSidecars(path: string): void {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try {
      lstatSync(path + suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    throw new Error('Unexpected SQLite sidecar');
  }
}

function pendingInSnapshot(input: string): number {
  const path = realpathSync(input);
  const before = statSync(path, { bigint: true });
  if (!before.isFile() || before.size === 0n) throw new Error('Not a snapshot file');
  noSidecars(path);

  const uri = pathToFileURL(path);
  uri.searchParams.set('mode', 'ro');
  uri.searchParams.set('immutable', '1');
  const db = new DatabaseSync(uri.href, { readOnly: true, allowExtension: false });
  let pending: number;
  try {
    db.exec('PRAGMA query_only = ON; PRAGMA trusted_schema = OFF');
    const table = db.prepare(
      "SELECT type, strict FROM pragma_table_list('exchange_spot_commands') WHERE schema = 'main'",
    ).get();
    if (table?.type !== 'table' || table.strict !== 1) throw new Error('No Spot command table');
    const column = db.prepare(
      "SELECT type FROM pragma_table_info('exchange_spot_commands', 'main') WHERE name = 'result'",
    ).get();
    if (column?.type !== 'TEXT') throw new Error('Unsupported Spot command schema');
    // A worker processes within one transaction. Until it commits, a row is pending;
    // no distinct running state or enqueue timestamp is persisted in this schema.
    const row = db.prepare(
      'SELECT COUNT(*) AS pending FROM main.exchange_spot_commands WHERE result IS NULL',
    ).get();
    if (typeof row?.pending !== 'number' || !Number.isSafeInteger(row.pending) || row.pending < 0) {
      throw new Error('Invalid pending count');
    }
    pending = row.pending;
  } finally {
    db.close();
  }
  noSidecars(path);
  const after = statSync(path, { bigint: true });
  if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
    throw new Error('Snapshot changed');
  }
  return pending;
}

function main(args: string[]): number {
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage);
    return 0;
  }
  const input = args[1];
  if (args.length !== 2 || args[0] !== '--db' || !input || input.startsWith('--') ||
      input === ':memory:' || /^[a-z][a-z0-9+.-]*:\/\//i.test(input) || /^file:/i.test(input)) {
    console.error(usage);
    return 2;
  }
  try {
    const pending = pendingInSnapshot(input);
    console.log(JSON.stringify({
      status: pending === 0 ? 'empty' : 'pending',
      pending,
      running: null,
      oldestQueuedAgeMs: null,
    }));
    return pending === 0 ? 0 : 1;
  } catch {
    // Do not echo the path, SQLite message, row data, or connection details.
    console.error('Spot queue unavailable: provide an unchanged standalone SQLite backup with the Spot command schema and no sidecars.');
    return 3;
  }
}

process.exitCode = main(process.argv.slice(2));
