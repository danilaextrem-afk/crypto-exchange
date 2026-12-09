import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

test('compiled Spot backup health runs without source files or dependencies', async t => {
  const root = mkdtempSync(join(tmpdir(), 'vx-compiled-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(new URL('../../backend/dist/', import.meta.url), join(root, 'dist'), { recursive: true });
  cpSync(new URL('../../backend/package.json', import.meta.url), join(root, 'package.json'));
  const load = path => import(pathToFileURL(join(root, 'dist', path)).href);
  const { openDatabase } = await load('db/database.js');
  const { backupDatabase } = await load('ops/backup.js');
  const source = join(root, 'synthetic.sqlite');
  const archives = join(root, 'archives');
  openDatabase(source).close();
  const { file } = await backupDatabase(source, archives, 2);
  const command = 'dist/ops/spot-latest-backup-cli.js';
  const check = (status) => {
    const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', command, archives, '3600'], {
      cwd: root, encoding: 'utf8', timeout: 15000,
    });
    assert.ifError(run.error);
    assert.equal(run.status, status, run.stderr + run.stdout);
    return JSON.parse(run.stdout);
  };
  const names = readdirSync(archives);
  const bytes = readFileSync(file);
  assert.equal(check(0).status, 'ok');
  assert.deepEqual(readFileSync(file), bytes);
  writeFileSync(file, 'damaged synthetic archive');
  const invalid = check(1);
  assert.equal(invalid.status, 'unverified');
  assert.equal(invalid.verification, 'failed');
  assert.deepEqual(readdirSync(archives), names);
});
