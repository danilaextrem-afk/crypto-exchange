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
  it('version 10 is left to Phase 10; every version is used once', () => {
    const versions = MIGRATIONS.map((m) => m.version);
    assert.equal(new Set(versions).size, versions.length, 'no number is used twice');
    assert.ok(!versions.includes(10), 'Phase 10 (another branch) owns version 10');
    assert.equal(MIGRATIONS.find((m) => m.name === PHASE11)?.version, 11);
  });

  it('a database created by the first Phase 11 build (journal recorded as version 10) is renumbered, nothing runs twice', () => {
    const db = openDatabase(':memory:');
    // The state such a database is in: the journal migration recorded as 10, no later migrations.
    db.run('DELETE FROM schema_migrations WHERE version = 12');
    db.exec('DROP INDEX demo_orders_user_open');
    db.run('UPDATE schema_migrations SET version = 10 WHERE version = 11');
    const result = migrate(db);
    assert.deepEqual(result.applied, [12], 'only the new index; the journal tables are not created again');
    const rows = db.all<{ version: number; name: string }>('SELECT version, name FROM schema_migrations WHERE version BETWEEN 10 AND 12 ORDER BY version');
    assert.deepEqual(rows.map((r) => [Number(r.version), r.name === PHASE11]), [[11, true], [12, false]]);
    // The journal still works after it.
    assert.equal(db.all('SELECT * FROM trade_journal').length, 0);
    assert.deepEqual(migrate(db).applied, []);
    db.close();
  });

  it('a database that ran Phase 10 as version 10 gets Phase 11 on top (the merged order)', () => {
    const db = openDatabase(':memory:');
    db.run("INSERT INTO schema_migrations (version, name, applied_at) VALUES (10, 'phase 10: persistent login lockouts, indexes for housekeeping and audit counters', 0)");
    assert.deepEqual(migrate(db).applied, [], 'Phase 10 row is not mistaken for Phase 11');
    assert.deepEqual(db.all<{ version: number }>('SELECT version FROM schema_migrations WHERE version BETWEEN 10 AND 12 ORDER BY version').map((r) => Number(r.version)), [10, 11, 12]);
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
