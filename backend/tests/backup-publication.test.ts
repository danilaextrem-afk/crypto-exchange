import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../src/db/database.ts';
import { SpotLedger } from '../src/exchange/spot-ledger.ts';
import { backupDatabase, verifyBackup } from '../src/ops/backup.ts';

const fixture = (t: { after(fn: () => void): void }) => {
  const dir = mkdtempSync(join(tmpdir(), 'vx-backup-publication-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, 'source.db');
  const archive = join(dir, 'archive');
  const stamp = new Date('2026-11-08T10:00:00Z');
  const addBalance = (id: string, units: string) => {
    const db = openDatabase(source);
    try { new SpotLedger(db).issueSandbox(id, 'synthetic', 'BTC', units); }
    finally { db.close(); }
  };
  addBalance('seed', '1');
  return { source, archive, stamp, addBalance };
};

test('a later snapshot collision preserves the previous verified backup byte-for-byte', async t => {
  const { source, archive, stamp, addBalance } = fixture(t);
  const first = await backupDatabase(source, archive, 2, stamp);
  const bytes = readFileSync(first.file);
  addBalance('next', '2');
  await assert.rejects(backupDatabase(source, archive, 2, stamp), /already exists for this UTC second/);
  assert.deepEqual(readFileSync(first.file), bytes);
  assert.equal(first.sha256, undefined);
  assert.equal(verifyBackup(first.file, { requireSpot: true }).integrity, 'ok');
  assert.deepEqual(readdirSync(archive), ['veltrix-20261108-100000.db']);
  const next = await backupDatabase(source, archive, 2, new Date(stamp.getTime() + 1000));
  assert.notDeepEqual(readFileSync(next.file), bytes);
  assert.deepEqual(readdirSync(archive).sort(), ['veltrix-20261108-100000.db', 'veltrix-20261108-100001.db']);
});

test('same-second concurrent backups publish exactly one intact snapshot and leave no staging files', async t => {
  const { source, archive, stamp } = fixture(t);
  const results = await Promise.allSettled([
    backupDatabase(source, archive, 2, stamp),
    backupDatabase(source, archive, 2, stamp),
  ]);
  const [success, ...others] = results.filter(r => r.status === 'fulfilled');
  assert.ok(success);
  assert.equal(others.length, 0);
  const rejected = results.find(r => r.status === 'rejected');
  assert.ok(rejected);
  assert.match(String(rejected.reason), /already exists for this UTC second/);
  assert.equal(statSync(success.value.file).mode & 0o777, 0o600);
  assert.equal(verifyBackup(success.value.file, { requireSpot: true }).integrity, 'ok');
  assert.deepEqual(readdirSync(archive), ['veltrix-20261108-100000.db']);
});

test('backup CLI emits a checksum for the exact published snapshot, which Spot preflight accepts', t => {
  const { source, archive } = fixture(t);
  const cli = fileURLToPath(new URL('../src/ops/backup-cli.ts', import.meta.url));
  const preflight = fileURLToPath(new URL('../scripts/spot-offline-restore-preflight.ts', import.meta.url));
  const run = (script: string, ...args: string[]) => spawnSync(process.execPath,
    ['--experimental-strip-types', '--no-warnings', script, ...args], {
      env: { ...process.env, DATABASE_PATH: source }, encoding: 'utf8', timeout: 10000,
    });
  const result = run(cli, '--out', archive, '--checksum');
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, true);
  const snapshot = readFileSync(report.file);
  assert.equal(report.sha256, createHash('sha256').update(snapshot).digest('hex'));
  assert.equal(report.bytes, snapshot.length);
  const checked = run(preflight, '--offline-copy', report.file, '--sha256', report.sha256);
  assert.ifError(checked.error);
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(JSON.parse(checked.stdout).stages.fingerprint, 'pass');
  assert.deepEqual(readFileSync(report.file), snapshot);
  const incompatible = run(cli, '--verify', report.file, '--checksum');
  assert.equal(incompatible.status, 1);
  assert.match(JSON.parse(incompatible.stdout).error, /for creating a backup/);
});
