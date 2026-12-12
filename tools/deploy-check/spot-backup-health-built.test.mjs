import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

test('compiled Spot backup health runs without source files or dependencies', async t => {
  const root = mkdtempSync(join(tmpdir(), 'vx-compiled-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const packaged = process.env.VELTRIX_PACKAGED_BACKUP_HEALTH_TEST === '1';
  const runtime = packaged ? process.cwd() : root;
  if (packaged) {
    assert.equal(existsSync(join(runtime, 'src')), false);
    assert.equal(existsSync(join(runtime, 'node_modules')), false);
  } else {
    cpSync(new URL('../../backend/dist/', import.meta.url), join(runtime, 'dist'), { recursive: true });
    cpSync(new URL('../../backend/package.json', import.meta.url), join(runtime, 'package.json'));
  }
  const load = path => import(pathToFileURL(join(runtime, 'dist', path)).href);
  const { openDatabase } = await load('db/database.js');
  const { backupDatabase } = await load('ops/backup.js');
  const source = join(root, 'synthetic.sqlite');
  const archives = join(root, 'archives');
  openDatabase(source).close();
  const { file } = await backupDatabase(source, archives, 2);
  const command = 'dist/ops/spot-latest-backup-cli.js';
  const check = (status) => {
    const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', command, archives, '3600'], {
      cwd: runtime, encoding: 'utf8', timeout: 15000,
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
