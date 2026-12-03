import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { SpotCommandQueue } from '../src/exchange/spot-command-queue.ts';
import { openDatabase } from '../src/db/database.ts';
import { MIGRATIONS } from '../src/db/migrations.ts';

const executable = fileURLToPath(new URL('../scripts/spot-queue-health.ts', import.meta.url));
const spotSchema = MIGRATIONS.find((migration) => migration.version === 30)!.sql;

function run(...args: string[]) {
  const result = spawnSync(process.execPath, [
    '--experimental-strip-types', '--disable-warning=ExperimentalWarning', '--import', 'data:text/javascript,Date.now=()=>5000', executable, ...args,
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
    assert.deepEqual(JSON.parse(empty.stdout), { status: 'empty', pending: 0, unknownPendingAgeCount: 0, running: null, oldestQueuedAgeMs: null });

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
    assert.deepEqual(JSON.parse(pending.stdout), { status: 'pending', pending: 2, unknownPendingAgeCount: 2, running: null, oldestQueuedAgeMs: null });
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

test('timestamps survive migration, restart and replay; unknown or future timestamps suppress the maximum', t => {
  const dir = mkdtempSync(join(tmpdir(), 'queue-age-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'snapshot.sqlite');
  const seed = openDatabase(path);
  seed.close();
  // Recreate the previous migration boundary with a real pending row.
  const old = new DatabaseSync(path);
  old.exec('ALTER TABLE exchange_spot_commands DROP COLUMN enqueued_at');
  old.exec('DELETE FROM schema_migrations WHERE version = 36');
  old.exec(`INSERT INTO exchange_spot_commands(account_id, idempotency_key, symbol, payload)
    VALUES ('a', 'old', 'BTCUSDT', '{}')`);
  old.close();
  const check = (pending: number, unknownPendingAgeCount: number, oldestQueuedAgeMs: number | null) => {
    const before = readFileSync(path);
    const report = run('--db', path);
    assert.equal(report.status, pending ? 1 : 0, report.stderr);
    assert.deepEqual(JSON.parse(report.stdout), { status: pending ? 'pending' : 'empty', pending,
      unknownPendingAgeCount, oldestQueuedAgeMs, running: null });
    assert.deepEqual(readFileSync(path), before);
    assert.deepEqual(readdirSync(dir), ['snapshot.sqlite']);
  };
  check(1, 1, null);
  const place = { kind: 'place', symbol: 'BTCUSDT', side: 'BUY', limitPrice: '1', quantity: '1', tif: 'IOC' } as const;
  const cancel = { kind: 'cancel', symbol: place.symbol, orderId: '1' } as const;
  let db = openDatabase(path);
  assert.equal(db.get('SELECT enqueued_at FROM exchange_spot_commands')?.enqueued_at, null);
  let clock = 1000;
  const queue = new SpotCommandQueue(db, () => clock);
  queue.enqueue('a', 'new', place);
  clock = 3000;
  queue.enqueue('a', 'cancel', cancel);
  db.close();
  check(3, 1, null);
  db = openDatabase(path);
  const restarted = new SpotCommandQueue(db, () => 7000);
  assert.equal(restarted.enqueue('a', 'new', place).replayed, true);
  restarted.processNext(place.symbol, () => ({ result: {}, events: [] }));
  db.close();
  check(2, 0, 4000);
  db = openDatabase(path);
  const later = new SpotCommandQueue(db, () => 7000);
  later.processNext(place.symbol, () => ({ result: {}, events: [] }));
  db.close();
  check(1, 0, 2000);
  db = openDatabase(path);
  new SpotCommandQueue(db, () => 7000).enqueue('a', 'future', cancel);
  db.close();
  check(2, 1, null);
});
