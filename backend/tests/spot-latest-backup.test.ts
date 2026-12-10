import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../src/db/database.ts';
import { backupDatabase } from '../src/ops/backup.ts';

test('operator checks only the newest archive and reports verification separately from age', async t => {
  const root = mkdtempSync(join(tmpdir(), 'vx-latest-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const check = (limit: string, status: number, dir = root) => {
    const run = spawnSync('npm', ['run', '--silent', 'backup:health', '--', dir, limit], {
      cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: 15000,
    });
    assert.ifError(run.error);
    assert.equal(run.status, status, run.stderr + run.stdout);
    return JSON.parse(run.stdout);
  };
  assert.equal(check('-1', 2).status, 'usage');
  assert.equal(check('60', 1, join(root, 'absent')).status, 'unavailable');
  assert.equal(check('60', 1).status, 'missing');
  const source = join(root, 'source.sqlite');
  openDatabase(source).close();
  const old = await backupDatabase(source, root, 2, new Date('2000-01-01T00:00:00Z'));
  assert.equal(check('60', 1).verification, 'passed');
  assert.equal(check('60', 1).status, 'stale');
  const fresh = await backupDatabase(source, root, 2);
  const bytes = readFileSync(fresh.file);
  const names = readdirSync(root);
  assert.equal(check('3600', 0).status, 'ok');
  assert.deepEqual(readFileSync(fresh.file), bytes);
  assert.deepEqual(readdirSync(root), names);
  writeFileSync(fresh.file, 'synthetic damaged archive');
  const bad = check('3600', 1);
  assert.equal(bad.freshness, 'fresh');
  assert.equal(bad.verification, 'failed');
  assert.equal(bad.status, 'unverified');
  assert.deepEqual(readdirSync(root), names);
  writeFileSync(join(root, 'veltrix-99991231-235959.db'), readFileSync(old.file));
  assert.equal(check('3600', 1).status, 'invalid-clock');
});
