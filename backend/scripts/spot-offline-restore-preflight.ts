// Usage: node scripts/spot-offline-restore-preflight.ts --offline-copy /absolute/temp/snapshot.sqlite
// Exit 0: snapshot passed the technical checks. Exit 1: NO-GO. Exit 2: usage.
// Pending work is informational: one offline copy cannot establish worker liveness.
import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { verifySpotBackupSchema } from '../src/ops/spot-restore-schema.ts';
import { offlinePath, reconcile } from './spot-reconcile-report.ts';
import { noSidecars, pendingInSnapshot } from './spot-queue-health.ts';

function inspect(args: string[]) {
  let stage: 'input' | 'schema' | 'reconciliation' | 'queue' | 'stability' = 'input';
  const stages = { input: 'skipped', schema: 'skipped', reconciliation: 'skipped', queue: 'skipped', stability: 'skipped' };
  let accounting: ReturnType<typeof reconcile> | null = null;
  let queue: (ReturnType<typeof pendingInSnapshot> & { running: null }) | null = null;
  try {
    const path = offlinePath(args);
    noSidecars(path);
    const before = statSync(path, { bigint: true });
    stages.input = 'pass';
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
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
        before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs ||
        queue.pending !== accounting.checked.pendingCommands) throw new Error('Inconsistent snapshot');
    stages.stability = 'pass';
    return { decision: accounting.ok ? 'GO' : 'NO-GO', stages, accounting, queue };
  } catch {
    stages[stage] = 'fail';
    return { decision: 'NO-GO', stages, accounting, queue };
  }
}

const args = process.argv.slice(2);
if (args.length !== 2 || args[0] !== '--offline-copy' || !args[1] || !isAbsolute(args[1])) {
  console.error('Usage: spot-offline-restore-preflight --offline-copy <absolute standalone temporary SQLite copy>');
  process.exitCode = 2;
} else {
  const report = inspect(args);
  console.log(JSON.stringify({ scope: 'offline-spot-snapshot', ...report }));
  process.exitCode = report.decision === 'GO' ? 0 : 1;
}
