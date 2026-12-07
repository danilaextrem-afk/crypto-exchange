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

test('operator backup syncs the file before linking and the archive directory before rotation', async t => {
  const { source, archive } = fixture(t);
  const old = await backupDatabase(source, archive, 1, new Date('2000-01-01T00:00:00Z'));
  const bytes = readFileSync(old.file);
  const cli = fileURLToPath(new URL('../src/ops/backup-cli.ts', import.meta.url));
  // Interpose only in the child CLI. Successful probes still call the real filesystem.
  const probe = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const { fsyncSync, linkSync, rmSync } = fs;
    fs.fsyncSync = fd => {
      const stage = fs.fstatSync(fd).isDirectory() ? 'directory' : 'file';
      process.stderr.write(stage + '\\n');
      if (stage === process.env.FAIL_SYNC) throw Object.assign(new Error('fixture failure'), { code: 'EIO' });
      fsyncSync(fd);
    };
    fs.linkSync = (...args) => { linkSync(...args); process.stderr.write('link\\n'); };
    fs.rmSync = (...args) => {
      if (args[0] === process.env.OLD_ARCHIVE) process.stderr.write('rotate\\n');
      return rmSync(...args);
    };
    syncBuiltinESMExports();
  `;
  for (const failure of ['file', 'directory', 'none']) {
    const run = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings',
      '--import', 'data:text/javascript,' + encodeURIComponent(probe), cli, '--out', archive, '--keep', '1'], {
      encoding: 'utf8', timeout: 15000, env: { ...process.env, DATABASE_PATH: source, OLD_ARCHIVE: old.file, FAIL_SYNC: failure },
    });
    assert.ifError(run.error);
    const report = JSON.parse(run.stdout);
    const stages = run.stderr.trim().split('\n');
    if (failure === 'none') {
      assert.equal(run.status, 0, run.stdout);
      assert.deepEqual(stages, ['file', 'link', 'directory', 'rotate']);
      assert.deepEqual(readdirSync(archive), [report.file.split('/').at(-1)]);
      assert.equal(verifyBackup(report.file).integrity, 'ok');
    } else {
      assert.equal(run.status, 1);
      assert.equal(report.ok, false);
      assert.match(report.error, /EIO.*rotation skipped/);
      assert.deepEqual(readFileSync(old.file), bytes);
      assert.deepEqual(stages, failure === 'file' ? ['file'] : ['file', 'link', 'directory']);
      const extra = readdirSync(archive).filter(name => join(archive, name) !== old.file);
      assert.equal(extra.length, failure === 'file' ? 0 : 1);
      if (extra.length) {
        const visible = join(archive, extra[0]!);
        assert.equal(verifyBackup(visible).integrity, 'ok');
        rmSync(visible); // Test-owned target; allow the next case to reuse the UTC second.
      }
    }
  }
});

test('a clock rollback preserves the latest backup and does not rotate existing snapshots', async t => {
  const { source, archive, stamp, addBalance } = fixture(t);
  const old = await backupDatabase(source, archive, 2, stamp);
  addBalance('newer', '2');
  const latest = await backupDatabase(source, archive, 2, new Date(stamp.getTime() + 2000));
  const names = readdirSync(archive).sort();
  const oldBytes = readFileSync(old.file);
  const latestBytes = readFileSync(latest.file);
  addBalance('rollback', '3');

  await assert.rejects(
    backupDatabase(source, archive, 1, new Date(stamp.getTime() + 1000)),
    /Backup timestamp predates an existing archive; nothing published or rotated/,
  );
  assert.deepEqual(readdirSync(archive).sort(), names);
  assert.deepEqual(readFileSync(old.file), oldBytes);
  assert.deepEqual(readFileSync(latest.file), latestBytes);
  assert.equal(verifyBackup(latest.file, { requireSpot: true }).integrity, 'ok');

  const recovered = await backupDatabase(source, archive, 1, new Date(stamp.getTime() + 3000));
  assert.deepEqual(readdirSync(archive), [recovered.file.split('/').at(-1)]);
  assert.equal(verifyBackup(recovered.file, { requireSpot: true }).integrity, 'ok');
});
