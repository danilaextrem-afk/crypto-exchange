import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { MIGRATIONS } from '../src/db/migrations.ts';

const executable = fileURLToPath(new URL('../scripts/spot-queue-health.ts', import.meta.url));
const spotSchema = MIGRATIONS.find((migration) => migration.version === 30)!.sql;

function run(...args: string[]) {
  const result = spawnSync(process.execPath, [
    '--experimental-strip-types', '--disable-warning=ExperimentalWarning', executable, ...args,
  ], { encoding: 'utf8', timeout: 5000 });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

test('Spot queue health CLI distinguishes empty from pending and changes no snapshot bytes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'spot-queue-health-'));
  // URI metacharacters must survive conversion to a file URL.
  const path = join(dir, 'synthetic #1%?.sqlite');
  try {
    const db = new DatabaseSync(path);
    try {
      db.exec(spotSchema);
      const put = db.prepare(
        'INSERT INTO exchange_spot_commands(account_id, idempotency_key, symbol, payload, result) VALUES (?, ?, ?, ?, ?)',
      );
      put.run('private-account', 'key0', 'SYNTHBTC', '{"marker":"private-payload"}', 'null');
    } finally {
      db.close();
    }
    const empty = run('--db', path);
    assert.equal(empty.status, 0, empty.stderr);
    assert.deepEqual(JSON.parse(empty.stdout), { status: 'empty', pending: 0, running: null, oldestQueuedAgeMs: null });

    // A checkpointed WAL-mode snapshot without sidecars must not acquire any on inspection.
    const add = new DatabaseSync(path);
    try {
      add.exec('PRAGMA journal_mode = WAL');
      const put = add.prepare(
        'INSERT INTO exchange_spot_commands(account_id, idempotency_key, symbol, payload, result) VALUES (?, ?, ?, ?, NULL)',
      );
      put.run('private-account', 'secret-key-one', 'SYNTHBTC', '{"marker":"private-payload"}');
      put.run('private-account', 'secret-key-two', 'SYNTHEUR', '{"marker":"private-payload"}');
      add.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally {
      add.close();
    }
    assert.deepEqual(readdirSync(dir), ['synthetic #1%?.sqlite']);
    const before = readFileSync(path);
    const pending = run('--db', path);
    assert.equal(pending.status, 1, pending.stderr);
    assert.equal(pending.stderr, '');
    assert.deepEqual(JSON.parse(pending.stdout), { status: 'pending', pending: 2, running: null, oldestQueuedAgeMs: null });
    assert.deepEqual(readFileSync(path), before);
    assert.deepEqual(readdirSync(dir), ['synthetic #1%?.sqlite']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Spot queue health CLI refuses implicit files, incompatible schemas and active journals', () => {
  const dir = mkdtempSync(join(tmpdir(), 'spot-queue-health-errors-'));
  try {
    assert.equal(run().status, 2);
    assert.equal(run('--db').status, 2);
    assert.equal(run('--db', ':memory:').status, 2);
    assert.equal(run('--db', 'file:/sensitive.sqlite').status, 2);
    assert.equal(run('--help').status, 0);
    const missing = run('--db', join(dir, 'private-missing.sqlite'));
    assert.equal(missing.status, 3);
    assert.equal(missing.stdout, '');
    assert.doesNotMatch(missing.stderr, /private-missing/);
    assert.deepEqual(readdirSync(dir), []);

    const invalid = join(dir, 'wrong.sqlite');
    writeFileSync(invalid, 'not a SQLite database');
    assert.equal(run('--db', invalid).status, 3);

    const incompatible = join(dir, 'incompatible.sqlite');
    const other = new DatabaseSync(incompatible);
    try {
      other.exec('CREATE VIEW exchange_spot_commands AS SELECT NULL AS result');
    } finally {
      other.close();
    }
    assert.equal(run('--db', incompatible).status, 3);
    const path = join(dir, 'wal.sqlite');
    const writer = new DatabaseSync(path);
    try {
      writer.exec('PRAGMA journal_mode = WAL');
      writer.exec(spotSchema);
      assert.ok(readdirSync(dir).includes('wal.sqlite-wal'));
      const active = run('--db', path);
      assert.equal(active.status, 3);
      assert.equal(active.stdout, '');
      assert.doesNotMatch(active.stderr, /wal\.sqlite/);
    } finally {
      writer.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
