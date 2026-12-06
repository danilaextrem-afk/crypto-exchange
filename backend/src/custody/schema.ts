/**
 * Custody tables live in their OWN schema ladder, not in `db/migrations.ts`, so custody work can not
 * collide with the version numbers other branches take. Intended placement: a SEPARATE SQLite file from
 * the trading ledger (see docs/security/CUSTODY-CONTROLS.md), so that someone who can write the ledger
 * database can not also rewrite the emergency or integrity records.
 */
import type { Database } from '../db/database.ts';

interface CustodyMigration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

const MIGRATIONS: readonly CustodyMigration[] = [
  {
    version: 1,
    name: 'emergency freeze event chain',
    sql: `
CREATE TABLE custody_freeze_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  at INTEGER NOT NULL CHECK(at >= 0),
  payload TEXT NOT NULL,
  prev_hash TEXT NOT NULL CHECK(length(prev_hash) = 64),
  hash TEXT NOT NULL UNIQUE CHECK(length(hash) = 64)
) STRICT;
CREATE TRIGGER custody_freeze_events_no_update BEFORE UPDATE ON custody_freeze_events
BEGIN SELECT RAISE(ABORT, 'custody freeze events are append-only'); END;
CREATE TRIGGER custody_freeze_events_no_delete BEFORE DELETE ON custody_freeze_events
BEGIN SELECT RAISE(ABORT, 'custody freeze events are append-only'); END;
`,
  },
];

export function ensureCustodySchema(db: Database): void {
  db.exec('CREATE TABLE IF NOT EXISTS custody_schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL)');
  const done = new Set(db.all<{ version: number }>('SELECT version FROM custody_schema_migrations').map((row) => Number(row.version)));
  for (const migration of MIGRATIONS) {
    if (done.has(migration.version)) continue;
    db.transaction(() => {
      db.exec(migration.sql);
      db.run('INSERT INTO custody_schema_migrations (version, name) VALUES (?, ?)', migration.version, migration.name);
    });
  }
}
