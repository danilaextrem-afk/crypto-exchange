import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Database, migrate } from '../src/db/database.ts';
import { MIGRATIONS } from '../src/db/migrations.ts';
import { verifyBackup } from '../src/ops/backup.ts';

const androidVersions = [40, 41, 42];
const backendVersions = [43, 44, 45, 46, 47, 48, 49, 50, 52, 53, 54];
const combinedIndexes = [
  'exchange_spot_orders_open_terms',
  'exchange_spot_portfolio_auto_due',
  'exchange_spot_journal_from_account',
  'exchange_spot_journal_to_account',
  'exchange_futures_open_orders',
];

for (const fixture of [
  { name: 'Android RC3', version: 42, present: androidVersions, missing: backendVersions },
  { name: 'Backend RC3', version: 54, present: backendVersions, missing: androidVersions },
]) {
  test('RC4 preserves data when upgrading ' + fixture.name, t => {
    const dir = mkdtempSync(join(tmpdir(), 'veltrix-rc4-upgrade-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'candidate.db');
    const before = new Database(path);
    try {
      before.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)');
      for (const migration of MIGRATIONS.filter(m => m.version <= 39 || fixture.present.includes(m.version))) {
        before.transaction(() => {
          before.exec(migration.sql);
          before.run('INSERT INTO schema_migrations VALUES (?, ?, 1)', migration.version, migration.name);
        });
      }
      if (fixture.version === 42) {
        before.exec(`INSERT INTO users (id, email, display_name, password_hash, created_at, updated_at, password_changed_at)
          VALUES ('fixture', 'fixture@example.com', 'Fixture', 'unused', 1, 1, 1);
          INSERT INTO exchange_spot_portfolio_snapshots VALUES ('fixture', 0, 1000, 'USDT', 'BTCUSDT', '10.5', 0);
          INSERT INTO exchange_spot_portfolio_auto VALUES ('fixture', 86400000);`);
      } else {
        before.run("INSERT INTO live_release_sequences VALUES ('testnet', 7, ?)", 'a'.repeat(64));
      }
      before.exec('PRAGMA journal_mode = DELETE');
    } finally { before.close(); }
    assert.equal(verifyBackup(path, { requireSpot: true }).schemaVersion, fixture.version);

    const upgrade = new Database(path);
    try {
      assert.deepEqual(migrate(upgrade, () => 2), { applied: [...fixture.missing, 55, 56], version: 56 });
      for (const index of combinedIndexes) {
        assert.ok(upgrade.get("SELECT name FROM sqlite_schema WHERE type = 'index' AND name = ?", index), index);
      }
      const historicalMarkers = upgrade.all<{ version: number }>(
        'SELECT version FROM schema_migrations WHERE version > 39 AND applied_at = 1 ORDER BY version',
      );
      assert.deepEqual(historicalMarkers.map(({ version }) => version), fixture.present);
    } finally { upgrade.close(); }

    const restart = new Database(path);
    try {
      assert.deepEqual(migrate(restart).applied, []);
      if (fixture.version === 42) {
        assert.equal(restart.get("SELECT subtotal FROM exchange_spot_portfolio_snapshots WHERE user_id = 'fixture'")?.subtotal, '10.5');
        assert.equal(restart.get("SELECT next_due_at FROM exchange_spot_portfolio_auto WHERE user_id = 'fixture'")?.next_due_at, 86400000);
      } else {
        assert.equal(restart.get("SELECT sequence FROM live_release_sequences WHERE venue_env = 'testnet'")?.sequence, 7);
      }
      assert.deepEqual(restart.all('PRAGMA foreign_key_check'), []);
      assert.equal(restart.get('PRAGMA integrity_check')?.integrity_check, 'ok');
      restart.exec('PRAGMA journal_mode = DELETE');
    } finally { restart.close(); }
    assert.equal(verifyBackup(path, { requireSpot: true }).schemaVersion, 56);
  });
}

test('restore rejects a transfer archive missing the approval guard', t => {
  const dir = mkdtempSync(join(tmpdir(), 'veltrix-transfer-restore-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'archive.db');
  const db = new Database(path);
  try {
    migrate(db);
    db.exec('DROP TRIGGER exchange_spot_transfer_require_approval');
    db.exec('PRAGMA journal_mode = DELETE');
  } finally { db.close(); }
  assert.throws(() => verifyBackup(path, { requireSpot: true }), /exchange_spot_transfer_require_approval/);
});
