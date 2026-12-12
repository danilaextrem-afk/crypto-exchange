import { closeSync, existsSync, openSync, readSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS } from '../db/migrations.ts';

// The independent Spot schema in this release is installed by these migrations.
const FIRST_SPOT_MIGRATION = 30;
const LAST_SPOT_MIGRATION = 35;
const spotMigrations = MIGRATIONS.filter(({ version }) => version >= FIRST_SPOT_MIGRATION && version <= LAST_SPOT_MIGRATION);
const spotPortfolioTables = new Set(['exchange_spot_portfolio_snapshots', 'exchange_spot_portfolio_auto', 'exchange_spot_transfers']);

/** A pinned restore candidate must stand alone; reject before SQLite can open a WAL file. */
export function requireStandaloneSpotBackup(file: string): void {
  if (['-wal', '-shm', '-journal'].some((suffix) => existsSync(file + suffix))) {
    throw new Error('Spot backup preflight needs a standalone SQLite copy without journal sidecars');
  }
  const header = Buffer.alloc(20);
  const fd = openSync(file, 'r');
  try {
    if (readSync(fd, header, 0, header.length, 0) !== header.length ||
        header.toString('ascii', 0, 16) !== 'SQLite format 3\0' ||
        header[18] !== 1 || header[19] !== 1) {
      throw new Error('Spot backup preflight needs a standalone SQLite copy in rollback-journal format');
    }
  } finally {
    closeSync(fd);
  }
}

type SchemaObject = { type: 'table' | 'index' | 'trigger' | 'view'; name: string; tbl_name: string; sql: string | null };
type Column = { name: string; type: string; required: number; pk: number; hidden: number; dflt_value: string | null };
const schemaObjects = (db: DatabaseSync, pattern = 'exchange_spot_*') => db.prepare(
  'SELECT type, name, tbl_name, sql FROM main.sqlite_schema WHERE name GLOB ? ORDER BY name',
).all(pattern) as SchemaObject[];
const columns = (db: DatabaseSync, table: string) => db.prepare(
  'SELECT name, type, "notnull" AS required, pk, hidden, dflt_value FROM pragma_table_xinfo(?) ORDER BY cid',
).all(table) as Column[];
const foreignKeys = (db: DatabaseSync, table: string) => db.prepare(
  'SELECT id, seq, "table", "from", "to", on_update, on_delete, "match" FROM pragma_foreign_key_list(?) ORDER BY id, seq',
).all(table);
const uniqueKeys = (db: DatabaseSync, table: string) => {
  const keys = db.prepare("SELECT name FROM pragma_index_list(?) WHERE origin = 'u'").all(table);
  const fields = db.prepare('SELECT name, coll, "desc" FROM pragma_index_xinfo(?) WHERE key = 1 ORDER BY seqno');
  return keys.map(({ name }) => JSON.stringify(fields.all(String(name)))).sort();
};
const primaryKey = (rows: Column[]) => rows.filter(({ pk }) => pk > 0).sort((a, b) => a.pk - b.pk).map(({ name }) => name);
const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

function incompatible(detail: string): never {
  throw new Error('Incompatible independent Spot backup schema: ' + detail);
}

/** Compare required Spot schema against shipped migrations, not application rows. */
export function verifySpotBackupSchema(archive: DatabaseSync): void {
  const applied = archive.prepare('SELECT name FROM schema_migrations WHERE version = ?');
  if (spotMigrations.length !== LAST_SPOT_MIGRATION - FIRST_SPOT_MIGRATION + 1) {
    throw new Error('This build has no complete independent Spot migration contract');
  }
  // Every optional Spot schema must agree with its migration marker.
  const enqueueTime = MIGRATIONS.find(({ version }) => version === 36)!;
  const deposits = MIGRATIONS.find(({ version }) => version === 37)!;
  const openAccountIndex = MIGRATIONS.find(({ version }) => version === 38)!;
  const portfolio = MIGRATIONS.find(({ version }) => version === 40)!;
  const portfolioAuto = MIGRATIONS.find(({ version }) => version === 41)!;
  const journalIndexes = MIGRATIONS.find(({ version }) => version === 42)!;
  const withdrawals = MIGRATIONS.find(({ version }) => version === 43)!;
  const dispatch = MIGRATIONS.find(({ version }) => version === 45)!;
  const destinations = MIGRATIONS.find(({ version }) => version === 46)!;
  const reviews = MIGRATIONS.find(({ version }) => version === 47)!;
  const releaseSequence = MIGRATIONS.find(({ version }) => version === 48)!;
  const hasTimestamp = columns(archive, 'exchange_spot_commands').some(c => c.name === 'enqueued_at');
  const objects = schemaObjects(archive);
  const requiredMigrations = [...spotMigrations];
  const objectNames = new Set(objects.map(({ name }) => name));
  const hasPortfolioAuto = applied.get(41) || objectNames.has('exchange_spot_portfolio_auto') ||
    objectNames.has('exchange_spot_portfolio_auto_due');
  const hasPortfolio = applied.get(40) || objectNames.has('exchange_spot_portfolio_snapshots') || hasPortfolioAuto;
  const hasJournalIndexes = applied.get(42) || objectNames.has('exchange_spot_journal_from_account') ||
    objectNames.has('exchange_spot_journal_to_account');
  const hasDispatch = applied.get(45)?.name === dispatch.name || objects.some(({ name }) =>
    name === 'exchange_spot_withdrawal_lab' || name === 'exchange_spot_withdrawal_dispatch');
  const hasDestinations = applied.get(46)?.name === destinations.name ||
    objects.some(({ name }) => name.startsWith('exchange_spot_withdrawal_destinations'));
  const hasReviews = applied.get(47)?.name === reviews.name ||
    columns(archive, 'exchange_spot_withdrawal_approvals').some(c => c.name === 'approved_by') ||
    objects.some(({ name }) => name.startsWith('exchange_spot_withdrawal_reviews') || name === 'exchange_spot_withdrawals_review_required');
  const newerWithdrawalSchema = hasDispatch || hasDestinations || hasReviews;
  const marker43 = applied.get(43);
  const withdrawalMarker = marker43 !== undefined && marker43.name !== releaseSequence.name;
  const oldWithdrawalMarker = applied.get(38)?.name === withdrawals.name && !withdrawalMarker && !newerWithdrawalSchema;
  const hasWithdrawals = newerWithdrawalSchema || oldWithdrawalMarker || withdrawalMarker ||
    objects.some(({ name }) => name.startsWith('exchange_spot_withdrawal'));
  const hasOpenIndex = (!oldWithdrawalMarker && applied.get(38)) || withdrawalMarker || newerWithdrawalSchema ||
    objects.some(({ name }) => name === 'exchange_spot_orders_open_account');
  const hasDeposits = hasOpenIndex || hasWithdrawals || applied.get(37) ||
    objects.some(({ name }) => name === 'exchange_spot_deposits' || name === 'exchange_spot_deposit_addresses');
  if (applied.get(36) || hasTimestamp || hasDeposits) requiredMigrations.push(enqueueTime);
  if (hasDeposits) requiredMigrations.push(deposits);
  if (hasOpenIndex) requiredMigrations.push(openAccountIndex);
  if (hasPortfolio) requiredMigrations.push(portfolio);
  if (hasPortfolioAuto) requiredMigrations.push(portfolioAuto);
  if (hasJournalIndexes) requiredMigrations.push(journalIndexes);
  if (hasWithdrawals) requiredMigrations.push(oldWithdrawalMarker ? { ...withdrawals, version: 38 } : withdrawals);
  if (hasDispatch) requiredMigrations.push(dispatch);
  if (hasDestinations || hasReviews) requiredMigrations.push(destinations);
  if (hasReviews) requiredMigrations.push(reviews);
  if (applied.get(55) || objects.some(obj => obj.name.startsWith('exchange_spot_transfer'))) {
    requiredMigrations.push(MIGRATIONS.find(migration => migration.version === 55)!);
  }
  if (applied.get(56) || objectNames.has('exchange_spot_orders_open_terms')) {
    requiredMigrations.push(MIGRATIONS.find(migration => migration.version === 56)!);
  }
  for (const migration of requiredMigrations) {
    if (applied.get(migration.version)?.name !== migration.name) {
      incompatible('missing or mismatched migration ' + migration.version);
    }
  }
  verifyObjects(archive, requiredMigrations, 'exchange_spot_*', incompatible, { exactTables: spotPortfolioTables });
}

export function verifyFuturesBackupSchema(archive: DatabaseSync): 'ABSENT' | 'LEGACY' | 'CURRENT' {
  const applied = archive.prepare('SELECT name FROM schema_migrations WHERE version = ?');
  const pattern = 'exchange_futures_*';
  const objects = schemaObjects(archive, pattern);
  const required = [44, 49, 50, 52, 53];
  const supported = new Set([...required, 54]);
  const installed = MIGRATIONS.filter(({ version, name }) => supported.has(version) && applied.get(version)?.name === name);
  if (objects.length === 0 && installed.length === 0) return 'ABSENT';
  const invalid = (detail: string): never => { throw new Error('Incompatible independent Futures backup schema: ' + detail); };
  if (installed[0]?.version !== 44) invalid('missing initial migration');
  verifyObjects(archive, installed, pattern, invalid, { rejectUnexpected: true });
  return required.every(version => installed.some(migration => migration.version === version)) ? 'CURRENT' : 'LEGACY';
}

function verifyObjects(archive: DatabaseSync, migrations: readonly { sql: string }[], pattern: string,
  invalid: (detail: string) => never,
  { rejectUnexpected = false, exactTables }: { rejectUnexpected?: boolean; exactTables?: ReadonlySet<string> } = {},
): void {
  // Build the expected structure only in memory. The file opened by verifyBackup
  // is never migrated, attached as a writer, or passed to the matching worker.
  const reference = new DatabaseSync(':memory:');
  try {
    for (const migration of migrations) reference.exec(migration.sql);
    const expectedObjects = schemaObjects(reference, pattern);
    const actualObjects = new Map(schemaObjects(archive, pattern).map((obj) => [obj.name, obj]));
    if (rejectUnexpected && expectedObjects.length !== actualObjects.size) invalid('schema objects do not match migration markers');
    const strictTable = archive.prepare(
      "SELECT strict FROM pragma_table_list WHERE schema = 'main' AND name = ? AND type = 'table'",
    );
    for (const expected of expectedObjects) {
      const actual = actualObjects.get(expected.name);
      if (actual?.type !== expected.type || actual.tbl_name !== expected.tbl_name) invalid('missing ' + expected.type + ' ' + expected.name);
      if ((rejectUnexpected || exactTables?.has(expected.name)) && actual.sql !== expected.sql) {
        invalid('changed definition of ' + expected.name);
      }
      if (expected.type !== 'table') {
        // For this exact migration family, require the actual shipped definitions
        // of named views/indexes/triggers, not merely an object using the same name.
        if (actual.sql !== expected.sql) invalid('changed ' + expected.type + ' ' + expected.name);
        continue;
      }
      if (strictTable.get(expected.name)?.strict !== 1) invalid('expected strict table ' + expected.name);
      const required = columns(reference, expected.name);
      const found = columns(archive, expected.name);
      const byName = new Map(found.map((column) => [column.name, column]));
      for (const column of required) {
        if (!same(byName.get(column.name), column)) invalid('missing or changed column ' + expected.name + '.' + column.name);
      }
      if (!same(primaryKey(found), primaryKey(required)) ||
          !same(foreignKeys(archive, expected.name), foreignKeys(reference, expected.name)) ||
          !same(uniqueKeys(archive, expected.name), uniqueKeys(reference, expected.name))) {
        invalid('changed key layout in ' + expected.name);
      }
    }
  } finally {
    reference.close();
  }
}
