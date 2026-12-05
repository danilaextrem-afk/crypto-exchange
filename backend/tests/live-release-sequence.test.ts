import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Database, openDatabase } from '../src/db/database.ts';
import { MIGRATIONS } from '../src/db/migrations.ts';
import { acceptLiveReleaseSequence } from '../src/live-trading/release-sequence.ts';
import { verifyBackup } from '../src/ops/backup.ts';

test('policy sequence and content survive restart, scoped to the venue environment', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'veltrix-live-policy-'));
  const path = join(scratch, 'policy.sqlite');
  const first = 'a'.repeat(64);
  const second = 'b'.repeat(64);
  let db = openDatabase(path);
  try {
    assert.equal(acceptLiveReleaseSequence(db, 'testnet', 2, second), true);
    db.close();
    db = openDatabase(path);
    assert.equal(acceptLiveReleaseSequence(db, 'testnet', 1, first), false);
    assert.equal(acceptLiveReleaseSequence(db, 'testnet', 2, first), false);
    assert.equal(acceptLiveReleaseSequence(db, 'testnet', 2, second), true);
    assert.equal(acceptLiveReleaseSequence(db, 'mainnet', 1, first), true);
    assert.equal(acceptLiveReleaseSequence(db, 'testnet', 3, first), true);
  } finally {
    db.close();
    rmSync(scratch, { recursive: true, force: true });
  }
});

for (const oldVersion of [43, 45, 46]) {
  test(`upgrades the prior policy marker ${oldVersion} without resetting its sequence`, t => {
    const scratch = mkdtempSync(join(tmpdir(), 'veltrix-live-policy-upgrade-'));
    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    const path = join(scratch, 'policy.sqlite');
    const policy = MIGRATIONS.find(({ version }) => version === 48)!;
    const withdrawal = MIGRATIONS.find(({ version }) => version === 43)!;
    const digest = 'a'.repeat(64);
    const legacy = new Database(path);
    try {
      legacy.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)');
      const migrations = [
        ...MIGRATIONS.filter(({ version }) => version <= 37),
        { ...withdrawal, version: 38 },
        { ...policy, version: oldVersion },
      ];
      for (const migration of migrations) {
        legacy.exec(migration.sql);
        legacy.run('INSERT INTO schema_migrations VALUES (?, ?, ?)', migration.version, migration.name, 1);
      }
      assert.equal(acceptLiveReleaseSequence(legacy, 'testnet', 3, digest), true);
      legacy.exec('PRAGMA journal_mode = DELETE');
    } finally { legacy.close(); }
    assert.equal(verifyBackup(path, { requireSpot: true }).integrity, 'ok');

    const upgraded = openDatabase(path);
    try {
      const markers = upgraded.all('SELECT version, name FROM schema_migrations WHERE version BETWEEN 43 AND 48 ORDER BY version');
      const expected = MIGRATIONS.filter(({ version }) => version >= 43 && version <= 48).map(({ version, name }) => ({ version, name }));
      assert.deepEqual(markers.map(row => ({ ...row })), expected);
      assert.equal(acceptLiveReleaseSequence(upgraded, 'testnet', 3, digest), true);
      assert.equal(acceptLiveReleaseSequence(upgraded, 'testnet', 2, digest), false);
    } finally { upgraded.close(); }
  });
}
