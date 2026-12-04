// Usage: node scripts/spot-offline-restore-preflight.ts --offline-copy /absolute/temp/snapshot.sqlite [--sha256 <expected>]
// Exit 0: snapshot passed the technical checks. Exit 1: NO-GO. Exit 2: usage.
// Pending work is informational: one offline copy cannot establish worker liveness.
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync, statSync, type BigIntStats } from 'node:fs';
import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { verifySpotBackupSchema } from '../src/ops/spot-restore-schema.ts';
import { offlinePath, reconcile } from './spot-reconcile-report.ts';
import { noSidecars, pendingInSnapshot } from './spot-queue-health.ts';

const sameSnapshot = (before: BigIntStats, after: BigIntStats): boolean =>
  before.dev === after.dev && before.ino === after.ino && before.size === after.size &&
  before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;

function matchesFingerprint(path: string, before: BigIntStats, expected: string): boolean {
  const fd = openSync(path, 'r');
  try {
    if (!sameSnapshot(before, fstatSync(fd, { bigint: true }))) return false;
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(256 * 1024);
    let read: number;
    while ((read = readSync(fd, buffer, 0, buffer.length, null)) !== 0) hash.update(buffer.subarray(0, read));
    return sameSnapshot(before, fstatSync(fd, { bigint: true })) && hash.digest('hex') === expected;
  } finally { closeSync(fd); }
}

function inspect(args: string[], expected?: string) {
  let stage: 'input' | 'fingerprint' | 'schema' | 'reconciliation' | 'queue' | 'stability' = 'input';
  const stages = { input: 'skipped', fingerprint: 'skipped', schema: 'skipped', reconciliation: 'skipped', queue: 'skipped', stability: 'skipped' };
  let accounting: ReturnType<typeof reconcile> | null = null;
  let queue: (ReturnType<typeof pendingInSnapshot> & { running: null }) | null = null;
  try {
    const path = offlinePath(args);
    noSidecars(path);
    const before = statSync(path, { bigint: true });
    stages.input = 'pass';
    if (expected !== undefined) {
      stage = 'fingerprint';
      if (!matchesFingerprint(path, before, expected)) throw new Error('Unexpected snapshot fingerprint');
      stages.fingerprint = 'pass';
    }
    stage = 'schema';
    const uri = pathToFileURL(path);
    uri.searchParams.set('mode', 'ro');
    uri.searchParams.set('immutable', '1');
    const db = new DatabaseSync(uri, { readOnly: true, allowExtension: false });
    try {
      db.exec('PRAGMA query_only = ON; PRAGMA trusted_schema = OFF');
      verifySpotBackupSchema(db);
    } finally { db.close(); }
    stages.schema = 'pass';
    stage = 'reconciliation';
    accounting = reconcile(path);
    stages.reconciliation = accounting.ok ? 'pass' : 'fail';
    stage = 'queue';
    queue = { ...pendingInSnapshot(path), running: null };
    stages.queue = queue.pending ? 'backlog' : 'empty';
    stage = 'stability';
    if (offlinePath(args) !== path) throw new Error('Snapshot path changed');
    noSidecars(path);
    const after = statSync(path, { bigint: true });
    if (!sameSnapshot(before, after) || queue.pending !== accounting.checked.pendingCommands) throw new Error('Inconsistent snapshot');
    stages.stability = 'pass';
    return { decision: accounting.ok ? 'GO' : 'NO-GO', stages, accounting, queue };
  } catch {
    stages[stage] = 'fail';
    return { decision: 'NO-GO', stages, accounting, queue };
  }
}

const args = process.argv.slice(2);
const hashArgument = args.length === 4 && args[2] === '--sha256' && /^[a-f0-9]{64}$/i.test(args[3] ?? '');
if ((!hashArgument && args.length !== 2) || args[0] !== '--offline-copy' || !args[1] || !isAbsolute(args[1])) {
  console.error('Usage: spot-offline-restore-preflight --offline-copy <absolute standalone temporary SQLite copy> [--sha256 <expected 64 hex digits>]');
  process.exitCode = 2;
} else {
  const report = inspect(args.slice(0, 2), hashArgument ? args[3]!.toLowerCase() : undefined);
  console.log(JSON.stringify({ scope: 'offline-spot-snapshot', ...report }));
  process.exitCode = report.decision === 'GO' ? 0 : 1;
}
