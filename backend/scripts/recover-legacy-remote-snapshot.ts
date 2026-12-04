// Offline recovery only. No remote store access and no publication over an existing file.
// node --experimental-strip-types scripts/recover-legacy-remote-snapshot.ts SOURCE EXPECTED_SHA256 OUTPUT
import { createHash } from 'node:crypto';
import { linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { verifyBackup } from '../src/ops/backup.ts';
import { openSnapshot } from '../src/ops/remote-backup.ts';

try {
  const [source, expected, output, ...extra] = process.argv.slice(2);
  if (!source || !expected || !output || extra.length || !/^[a-fA-F0-9]{64}$/.test(expected)) {
    throw new Error('usage: recover-legacy-remote-snapshot.ts SOURCE TRUSTED_SHA256 OUTPUT');
  }
  const key = process.env.REMOTE_BACKUP_KEY;
  if (!key || key.length < 32) throw new Error('REMOTE_BACKUP_KEY must be set');
  const bytes = readFileSync(source);
  if (createHash('sha256').update(bytes).digest('hex') !== expected.toLowerCase()) throw new Error('snapshot digest does not match the independently trusted SHA-256');
  const plain = openSnapshot(bytes.toString('utf8'), key); // Only VXS1, never a named automatic snapshot.
  const destination = resolve(output);
  const staging = mkdtempSync(join(dirname(destination), '.vx-legacy-recovery-'));
  try {
    const temp = join(staging, 'snapshot.db');
    writeFileSync(temp, plain, { mode: 0o600, flag: 'wx' });
    const verified = verifyBackup(temp);
    linkSync(temp, destination); // Atomic no-replace publication; never overwrite the running DB.
    process.stdout.write(JSON.stringify({ ok: true, ...verified }) + '\n');
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
} catch (error) {
  process.stderr.write('Legacy recovery refused: ' + (error instanceof Error ? error.message : String(error)) + '\n');
  process.exitCode = 1;
}
