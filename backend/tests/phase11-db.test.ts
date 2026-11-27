/**
 * Phase 11, database: the migration number that clashed with Phase 10, and the query plans of the hot
 * open-order queries (no scan over the open orders of other users).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { migrate, openDatabase } from '../src/db/database.ts';
import { MIGRATIONS } from '../src/db/migrations.ts';

const PHASE11 = 'Phase 11: trading journal; percent price alerts';

describe('Phase 11 migrations', () => {
  it('version 10 belongs to Phase 10 (merged), 11 to Phase 11; every version is used once, in order', () => {
    const versions = MIGRATIONS.map((m) => m.version);
    assert.equal(new Set(versions).size, versions.length, 'no number is used twice');
    assert.deepEqual(versions, [...versions].sort((a, b) => a - b));
    assert.match(MIGRATIONS.find((m) => m.version === 10)?.name ?? '', /phase 10/i);
    assert.equal(MIGRATIONS.find((m) => m.name === PHASE11)?.version, 11);
  });

  /** Undo Phase 10's migration in a fresh database (as if it never ran there). */
  const withoutPhase10 = (db: ReturnType<typeof openDatabase>) => {
    db.exec('DROP TABLE auth_failures; DROP INDEX sessions_expires; DROP INDEX audit_log_event;');
    db.run('DELETE FROM schema_migrations WHERE version = 10');
  };
  /** Undo Phase 11's migrations 11-12. */
  const withoutPhase11 = (db: ReturnType<typeof openDatabase>) => {
    db.exec('DROP TABLE trade_journal; DROP INDEX demo_orders_user_open; ALTER TABLE price_alerts DROP COLUMN change_percent; ALTER TABLE price_alerts DROP COLUMN base_price;');
    db.run('DELETE FROM schema_migrations WHERE version IN (11, 12)');
  };

  it('a database created by the first Phase 11 build (journal recorded as version 10, no Phase 10) is renumbered; Phase 10 then runs; nothing runs twice', () => {
    const db = openDatabase(':memory:');
    withoutPhase10(db);
    db.run('DELETE FROM schema_migrations WHERE version = 12');
    db.exec('DROP INDEX demo_orders_user_open');
    db.run('UPDATE schema_migrations SET version = 10 WHERE version = 11');
    const result = migrate(db);
    assert.deepEqual(result.applied, [10, 12], 'Phase 10 and the new index; the journal tables are not created again');
    const rows = db.all<{ version: number; name: string }>('SELECT version, name FROM schema_migrations WHERE version BETWEEN 10 AND 12 ORDER BY version');
    assert.deepEqual(rows.map((r) => [Number(r.version), r.name === PHASE11]), [[10, false], [11, true], [12, false]]);
    assert.equal(db.all('SELECT * FROM trade_journal').length, 0);
    assert.equal(db.all('SELECT * FROM auth_failures').length, 0);
    assert.deepEqual(migrate(db).applied, []);
    db.close();
  });

  it('a database of the Phase 10 branch (10 done, no Phase 11) gets Phase 11 on top; Phase 10 is not mistaken for Phase 11', () => {
    const db = openDatabase(':memory:');
    withoutPhase11(db);
    assert.deepEqual(migrate(db).applied, [11, 12]);
    assert.deepEqual(db.all<{ version: number }>('SELECT version FROM schema_migrations WHERE version BETWEEN 10 AND 12 ORDER BY version').map((r) => Number(r.version)), [10, 11, 12]);
    assert.equal(db.all('SELECT * FROM trade_journal').length, 0);
    db.close();
  });
});

describe('Phase 11 query plans: open orders', () => {
  const plan = (sql: string, ...args: string[]) => {
    const db = openDatabase(':memory:');
    const detail = db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...args).map((r) => r.detail).join(' | ');
    db.close();
    return detail;
  };

  it('placing an order counts the open orders of THIS user only', () => {
    assert.match(plan('SELECT COUNT(*) AS n FROM demo_orders WHERE user_id = ? AND is_open = 1', 'u'), /USING (COVERING )?INDEX demo_orders_user_open \(user_id=\?\)/);
  });

  it('the open list of a user (all pairs, one pair) does not scan other users', () => {
    // The exact statements of DemoLedger.openOrders.
    assert.match(plan('SELECT payload FROM demo_orders INDEXED BY demo_orders_user_open WHERE user_id = ? AND is_open = 1 ORDER BY seq ASC', 'u'), /INDEX demo_orders_user_open \(user_id=\?\)/);
    assert.match(plan('SELECT payload FROM demo_orders INDEXED BY demo_orders_user_open WHERE user_id = ? AND is_open = 1 AND symbol = ? ORDER BY seq ASC', 'u', 'BTCUSDT'), /INDEX demo_orders_user_open \(user_id=\? AND symbol=\?\)/);
  });

  it('the matching round reads the open orders of one pair by index, never the whole table', () => {
    assert.match(plan('SELECT order_id, user_id, payload FROM demo_orders WHERE is_open = 1 AND symbol = ? ORDER BY seq ASC', 'BTCUSDT'), /INDEX demo_orders_open \(is_open=\? AND symbol=\?\)/);
    assert.match(plan('SELECT fingerprint, payload FROM demo_orders WHERE user_id = ? AND client_order_id = ?', 'u', 'c'), /INDEX sqlite_autoindex_demo_orders_2 \(user_id=\? AND client_order_id=\?\)/);
  });
});
