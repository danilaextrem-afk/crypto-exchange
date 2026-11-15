/**
 * Database check (see scripts/db-check.ts and docs/final/DATABASE.md): migration from empty and its re-run, the index of
 * migration 23, WAL readers while a writer holds the lock, SQLITE_BUSY, a writer killed mid-transaction, and
 * backup -> restore with reconciliation equality.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { Database, migrate, openDatabase } from '../src/db/database.ts';
import { MIGRATIONS } from '../src/db/migrations.ts';
import { POST_FROM } from '../src/community/community-service.ts';
import { backupDatabase } from '../src/ops/backup.ts';
import { checkIntegrity } from '../src/ops/integrity.ts';
import { addUsers, isBusy, marketOrder, openStack } from '../scripts/db-check-lib.ts';

const dir = mkdtempSync(join(tmpdir(), 'vx-durability-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const plan = (db: Database, sql: string, ...params: Array<string | number>): string[] => db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params).map((r) => r.detail);

describe('migrations: empty database to latest', () => {
  it('applies every migration once, records them, and a re-run changes nothing', () => {
    const db = new Database(join(dir, 'm.db'));
    const first = migrate(db);
    assert.deepEqual(first.applied, MIGRATIONS.map((m) => m.version));
    const schema = JSON.stringify(db.all('SELECT type, name, sql FROM sqlite_master ORDER BY type, name'));
    assert.deepEqual(migrate(db).applied, []);
    assert.equal(JSON.stringify(db.all('SELECT type, name, sql FROM sqlite_master ORDER BY type, name')), schema);
    assert.equal(db.all<{ integrity_check: string }>('PRAGMA integrity_check')[0]?.integrity_check, 'ok');
    assert.deepEqual(db.all('PRAGMA foreign_key_check'), []);
    db.close();
  });

  it('migration 23: deleting an order finds its trades through an index (no scan of demo_trades)', () => {
    assert.ok(MIGRATIONS.some((m) => m.version === 23));
    const db = openDatabase(':memory:');
    assert.deepEqual(plan(db, 'SELECT 1 FROM demo_trades WHERE order_id = ?', 'o').filter((d) => /^SCAN /.test(d) && !/USING (COVERING )?INDEX/.test(d)), []);
    // control: without the index the same statement scans, which is what made account reset slow
    db.exec('DROP INDEX demo_trades_order');
    // (different SQL text: the Database class caches prepared statements by text)
    assert.ok(plan(db, 'SELECT 2 FROM demo_trades WHERE order_id = ?', 'o').some((d) => /^SCAN /.test(d)));
    db.close();
  });
});

describe('community feed filtered by author', () => {
  it('uses community_posts_author, not a walk over every post by seq', () => {
    const db = openDatabase(':memory:');
    const sql = POST_FROM + ' WHERE x.author_id = ? AND x.deleted_at IS NULL AND x.hidden_at IS NULL AND x.seq < ? ORDER BY x.seq DESC LIMIT ?';
    assert.ok(plan(db, sql, 'u', 1e15, 21).some((d) => /community_posts_author/.test(d)));
    // control: the former "(? IS NULL OR author_id = ?)" form does not use the author index
    const old = POST_FROM + ' WHERE x.deleted_at IS NULL AND x.hidden_at IS NULL AND x.seq < ? AND (? IS NULL OR x.author_id = ?) ORDER BY x.seq DESC LIMIT ?';
    assert.ok(!plan(db, old, 1e15, 'u', 'u', 21).some((d) => /community_posts_author/.test(d)));
    db.close();
  });
});

describe('WAL: one writer, many readers, SQLITE_BUSY', () => {
  it('a reader on another connection is not blocked while a writer holds an open transaction, and sees only committed data', () => {
    const path = join(dir, 'wal.db');
    const writer = openDatabase(path);
    addUsers(writer, 'w-', 3);
    const reader = new Database(path);
    writer.exec('BEGIN IMMEDIATE');
    writer.run("INSERT INTO users (id, email, display_name, password_hash, created_at, updated_at, password_changed_at) VALUES ('late', 'late@example.com', 'T', 'x', 0, 0, 0)");
    assert.equal(Number(reader.get<{ n: number }>('SELECT COUNT(*) AS n FROM users')?.n), 3, 'uncommitted row invisible, read not blocked');
    writer.exec('COMMIT');
    assert.equal(Number(reader.get<{ n: number }>('SELECT COUNT(*) AS n FROM users')?.n), 4);
    reader.close();
    writer.close();
  });

  it('a second writer fails fast with SQLITE_BUSY when busy_timeout is 0 and the first holds the lock', () => {
    const path = join(dir, 'busy.db');
    const first = openDatabase(path);
    const second = new Database(path);
    second.exec('PRAGMA busy_timeout = 0');
    first.exec('BEGIN IMMEDIATE');
    let caught: unknown;
    try {
      second.transaction(() => undefined);
    } catch (error) {
      caught = error;
    }
    assert.ok(isBusy(caught), `expected SQLITE_BUSY, got ${String(caught)}`);
    first.exec('ROLLBACK');
    assert.doesNotThrow(() => second.transaction(() => undefined), 'the lock is free again');
    assert.equal(Number(second.get<{ timeout: number }>('PRAGMA busy_timeout')?.timeout), 0);
    assert.equal(Number(new Database(path).get<{ timeout: number }>('PRAGMA busy_timeout')?.timeout), 5000, 'the production default');
    first.close();
    second.close();
  });
});

describe('crash: a writer killed in the middle of a transaction', () => {
  const run = async (path: string, mode: string, killAfterMs: number): Promise<void> => {
    const child = spawn(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', new URL('../scripts/db-check-child.ts', import.meta.url).pathname, path, mode, 'ku-', '20'], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise<void>((ok, bad) => {
      child.once('error', bad);
      child.stdout.once('data', () => ok());
    });
    await new Promise((r) => setTimeout(r, killAfterMs));
    await new Promise<void>((done) => {
      child.once('exit', () => done());
      child.kill('SIGKILL');
    });
  };

  it('SIGKILL with an uncommitted transaction leaves no partial ledger entries; SIGKILL during a stream of orders leaves balanced books', async () => {
    const path = join(dir, 'kill.db');
    const s = openStack(path, 'k-');
    const users = addUsers(s.db, 'ku-', 20);
    for (let i = 0; i < 200; i++) marketOrder(s.ledger, users[i % 20] ?? 'x', 'seed', Math.floor(i / 20));
    const ledgerBefore = Number(s.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM demo_ledger')?.n);
    s.db.close();

    await run(path, 'open-tx', 100);
    let db = openDatabase(path);
    assert.equal(Number(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM demo_ledger WHERE entry_id LIKE 'partial-%'")?.n), 0, 'the uncommitted rows are gone');
    assert.equal(Number(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM demo_ledger')?.n), ledgerBefore);
    assert.equal(checkIntegrity(db).ok, true);
    db.close();

    for (const wait of [80, 250]) {
      await run(path, 'orders', wait);
      db = openDatabase(path);
      const report = checkIntegrity(db);
      assert.equal(report.ok, true, JSON.stringify(report.violations));
      const filledWithoutLedger = Number(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM demo_orders o WHERE o.status = 'FILLED' AND NOT EXISTS (SELECT 1 FROM demo_ledger l WHERE l.order_id = o.order_id)")?.n);
      const filledWithoutSystem = Number(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM demo_orders o WHERE o.status = 'FILLED' AND NOT EXISTS (SELECT 1 FROM system_ledger s WHERE s.order_id = o.order_id)")?.n);
      assert.equal(filledWithoutLedger, 0);
      assert.equal(filledWithoutSystem, 0);
      assert.ok(Number(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM demo_ledger')?.n) >= ledgerBefore, 'committed orders survive');
      db.close();
    }
    const again = openStack(path, 'k2-', false);
    assert.equal(again.reconciliation.run({ users: 'all' }).ok, true, 'users + system accounts = 0 after the crashes');
    again.db.close();
  });
});

describe('backup -> restore', () => {
  it('the restored file equals the source (row counts, ledger sums), passes integrity and reconciles', async () => {
    const path = join(dir, 'bk.db');
    const s = openStack(path, 'b-');
    const users = addUsers(s.db, 'bu-', 30);
    for (let i = 0; i < 300; i++) marketOrder(s.ledger, users[i % 30] ?? 'x', 'bk', Math.floor(i / 30));
    const counts = (db: Database) => ['users', 'demo_orders', 'demo_trades', 'demo_ledger', 'system_ledger'].map((t) => Number(db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`)?.n));
    const sums = (db: Database) => JSON.stringify(db.all('SELECT user_id, asset, amount FROM demo_balances ORDER BY user_id, asset'));
    const expected = { counts: counts(s.db), sums: sums(s.db) };
    const report = await backupDatabase(path, join(dir, 'backups'), 3, new Date('2026-11-13T10:00:00Z'));
    s.db.close();
    const restoredPath = join(dir, 'restored.db');
    copyFileSync(report.file, restoredPath);
    const restored = openStack(restoredPath, 'r-');
    assert.deepEqual(counts(restored.db), expected.counts);
    assert.equal(sums(restored.db), expected.sums);
    assert.equal(checkIntegrity(restored.db).ok, true);
    assert.equal(restored.reconciliation.run({ users: 'all' }).ok, true);
    assert.deepEqual(restored.db.all('PRAGMA foreign_key_check'), []);
    restored.db.close();
  });
});
