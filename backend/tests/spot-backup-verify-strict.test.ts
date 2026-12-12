import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../src/db/database.ts';
import { MIGRATIONS } from '../src/db/migrations.ts';
import { backupDatabase } from '../src/ops/backup.ts';

const cli = fileURLToPath(new URL('../src/ops/backup-cli.ts', import.meta.url));

test('strict Spot preflight checks migration identity and shape without changing the archive or default verification', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'veltrix-strict-spot-restore-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sandboxPath = join(dir, 'sandbox.sqlite');
  const db = openDatabase(sandboxPath);
  db.close();
  const good = await backupDatabase(sandboxPath, join(dir, 'archives'));
  const invoke = (...args: string[]) => {
    const run = spawnSync(process.execPath, ['--experimental-strip-types', cli, ...args],
      { encoding: 'utf8', timeout: 15_000, env: { ...process.env, DATABASE_PATH: sandboxPath, BACKUP_DIR: join(dir, 'no-backup') } });
    assert.ifError(run.error);
    assert.equal(run.signal, null, run.stderr);
    const output: { ok: boolean; integrity?: string; spotSchema?: string; error?: string } = JSON.parse(run.stdout);
    return { exit: run.status, ...output };
  };

  const cleanBytes = readFileSync(good.file);
  const cleanDirectory = readdirSync(join(dir, 'archives')).sort();
  const valid = invoke('--require-spot', '--verify', good.file);
  assert.equal(valid.exit, 0);
  assert.equal(valid.ok, true);
  assert.equal(valid.integrity, 'ok');
  assert.equal(valid.spotSchema, 'ok');
  assert.deepEqual(readFileSync(good.file), cleanBytes);
  assert.deepEqual(readdirSync(join(dir, 'archives')).sort(), cleanDirectory);

  const portfolioSql = MIGRATIONS.find(({ version }) => version === 40)!.sql;
  const fixtures = [
    { name: 'migration', sql: "UPDATE schema_migrations SET name = 'other fixture' WHERE version = 30", error: /mismatched migration 30/ },
    { name: 'table', sql: 'DROP TABLE exchange_spot_journal', error: /missing table exchange_spot_journal/ },
    { name: 'column', sql: 'ALTER TABLE exchange_spot_trades DROP COLUMN taker_fee', error: /changed column exchange_spot_trades\.taker_fee/ },
    { name: 'trigger', sql: 'DROP TRIGGER exchange_spot_journal_no_updates', error: /missing trigger exchange_spot_journal_no_updates/ },
    { name: 'open-index-missing', sql: 'DROP INDEX exchange_spot_orders_open_account', error: /missing index exchange_spot_orders_open_account/ },
    { name: 'open-index-modified', sql: 'DROP INDEX exchange_spot_orders_open_account; CREATE INDEX exchange_spot_orders_open_account ON exchange_spot_orders(account_id)', error: /changed index exchange_spot_orders_open_account/ },
    { name: 'portfolio-marker', sql: "UPDATE schema_migrations SET name = 'other fixture' WHERE version = 40", error: /mismatched migration 40/ },
    { name: 'portfolio-day-check', sql: 'DROP TABLE exchange_spot_portfolio_snapshots; ' +
      portfolioSql.replace('BETWEEN 0 AND 100000000', 'BETWEEN 0 AND 100000001'), error: /changed definition of exchange_spot_portfolio_snapshots/ },
    { name: 'portfolio-auto-marker', sql: 'DELETE FROM schema_migrations WHERE version = 41', error: /mismatched migration 41/ },
    { name: 'portfolio-auto-index', sql: 'DROP INDEX exchange_spot_portfolio_auto_due', error: /missing index exchange_spot_portfolio_auto_due/ },
    { name: 'journal-index-marker', sql: 'DELETE FROM schema_migrations WHERE version = 42', error: /mismatched migration 42/ },
    { name: 'journal-index-definition', sql: 'DROP INDEX exchange_spot_journal_from_account; CREATE INDEX exchange_spot_journal_from_account ON exchange_spot_journal(to_account)', error: /changed index exchange_spot_journal_from_account/ },
    { name: 'wal', sql: 'PRAGMA journal_mode = WAL', error: /standalone SQLite copy/ },
  ];
  for (const fixture of fixtures) {
    const path = join(dir, fixture.name + '.sqlite');
    copyFileSync(good.file, path);
    const clone = new DatabaseSync(path);
    try {
      clone.exec(fixture.sql);
      assert.equal(clone.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
    } finally {
      clone.close();
    }

    const before = readFileSync(path);
    const directory = readdirSync(dir).sort();
    const refused = invoke('--verify', path, '--require-spot');
    assert.equal(refused.exit, 1, fixture.name);
    assert.equal(refused.ok, false, fixture.name);
    assert.match(refused.error ?? '', fixture.error);
    assert.deepEqual(readFileSync(path), before);
    assert.deepEqual(readdirSync(dir).sort(), directory, 'strict verification must not create journal or backup files');

    if (fixture.name !== 'wal') {
      const legacy = invoke('--verify', path);
      assert.equal(legacy.exit, 0);
      assert.equal(legacy.integrity, 'ok');
      assert.equal(legacy.spotSchema, undefined);
    }
  }

  for (const args of [['--require-spot'], ['--verify'], ['--verify', '--require-spot']]) {
    const before = readdirSync(dir).sort();
    assert.equal(invoke(...args).exit, 1);
    assert.deepEqual(readdirSync(dir).sort(), before, 'a malformed verification command must not create a backup');
  }
});
