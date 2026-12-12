import { transferViolations, type TransferManifest } from './spot-transfer-evidence.ts';
import { closeSync, existsSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { Database, SqlValue } from '../src/db/database.ts';
import { SandboxFuturesSettlement, type FuturesInstrument } from '../src/exchange/futures-settlement.ts';
import { checkSpotIntegrity } from '../src/exchange/spot-integrity.ts';
import { readSpotJournalSnapshot } from '../src/integrity/spot-journal-snapshot.ts';
import { verifyFuturesBackupSchema } from '../src/ops/spot-restore-schema.ts';

class InputError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

export function offlinePath(args: readonly string[]): string {
  const input = args[1];
  if (args.length !== 2 || args[0] !== '--offline-copy' || !input || !isAbsolute(input)) {
    throw new InputError('expected_absolute_offline_copy');
  }
  const stat = lstatSync(input);
  if (!stat.isFile() || stat.nlink !== 1) throw new InputError('offline_copy_must_be_unshared_regular_file');
  const nativePath = realpathSync(input);
  const underTemp = relative(realpathSync(tmpdir()), nativePath);
  if (underTemp === '' || isAbsolute(underTemp) || underTemp === '..' || underTemp.startsWith(`..${sep}`)) {
    throw new InputError('offline_copy_must_be_under_temp');
  }
  if (['-wal', '-shm', '-journal'].some((suffix) => existsSync(nativePath + suffix))) {
    throw new InputError('offline_copy_has_sidecars');
  }
  const handle = openSync(nativePath, 'r');
  try {
    const header = Buffer.alloc(20);
    const bytes = readSync(handle, header, 0, header.length, 0);
    if (bytes !== header.length || header.subarray(0, 16).toString('ascii') !== 'SQLite format 3\0' ||
        header[18] !== 1 || header[19] !== 1) {
      // The copy must use rollback-journal format; do not silently ignore uncheckpointed WAL pages.
      throw new InputError('offline_copy_must_use_delete_journal');
    }
  } finally {
    closeSync(handle);
  }
  return nativePath;
}

export function reconcile(path: string, includeFutures = false, transfers?: TransferManifest) {
  const uri = pathToFileURL(path);
  uri.searchParams.set('mode', 'ro');
  uri.searchParams.set('immutable', '1');
  const db = new DatabaseSync(uri, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON; BEGIN');
    type Reader = Pick<Database, 'all' | 'get' | 'iterate' | 'transaction'>;
    const reader: Reader = {
      all: <T extends object>(sql: string, ...args: SqlValue[]) =>
        db.prepare(sql).all(...args) as T[],
      get: <T extends object>(sql: string, ...args: SqlValue[]) =>
        db.prepare(sql).get(...args) as T | undefined,
      iterate: <T extends object>(sql: string, ...args: SqlValue[]) =>
        db.prepare(sql).iterate(...args) as IterableIterator<T>,
      // checkSpotIntegrity and SpotLedger.reconcile nest transactions. Both only read; the CLI's
      // outer read transaction supplies their shared snapshot without Database's BEGIN IMMEDIATE.
      transaction: <T>(fn: () => T): T => fn(),
    };
    const invariants = {
      sqlite_integrity: 0,
      sqlite_foreign_key: 0,
      spot_journal_vs_balance: 0,
      spot_transfer_evidence: transferViolations(db, transfers),
      spot_invalid_amount: 0,
      spot_locked_vs_orders: 0,
      spot_fees_vs_trades: 0,
      spot_deposits_vs_journal: 0,
      spot_withdrawals_vs_journal: 0,
      spot_outbox_gapped_symbols: 0,
      spot_outbox_uncommitted_or_wrong_symbol: 0,
      spot_trade_event_missing_or_duplicate: 0,
      spot_trade_event_mismatch: 0,
    };
    const counts = (query: string) => {
      const row = db.prepare(query).get();
      if (typeof row?.n !== 'number' || !Number.isSafeInteger(row.n)) throw new Error('Invalid count');
      return row.n;
    };
    const integrity = db.prepare('PRAGMA integrity_check').all();
    invariants.sqlite_integrity = integrity.length === 1 && integrity[0]?.integrity_check === 'ok' ? 0
      : Math.max(1, integrity.length);
    invariants.sqlite_foreign_key = counts('SELECT COUNT(*) AS n FROM pragma_foreign_key_check');
    // Just this reviewed, read-only consumer needs the nominal Database class. The narrowed object
    // has no mutation functions, and SQLite itself independently rejects writes.
    checkSpotIntegrity(reader as Database, ({ check }) => {
      if (check !== 'spot_journal_vs_balance' && check !== 'spot_invalid_amount' &&
          check !== 'spot_locked_vs_orders' && check !== 'spot_fees_vs_trades' &&
          check !== 'spot_deposits_vs_journal' && check !== 'spot_withdrawals_vs_journal') throw new Error('Unknown invariant');
      invariants[check] += 1;
    });
    invariants.spot_outbox_gapped_symbols = counts(`
      SELECT COUNT(*) AS n FROM (
        SELECT symbol FROM exchange_spot_outbox GROUP BY symbol HAVING COUNT(*) <> MAX(seq)
      )`);
    invariants.spot_outbox_uncommitted_or_wrong_symbol = counts(`
      SELECT COUNT(*) AS n FROM exchange_spot_outbox AS outbox
      LEFT JOIN exchange_spot_commands AS command ON command.seq = outbox.command_seq
      WHERE command.result IS NULL OR command.symbol <> outbox.symbol`);
    invariants.spot_trade_event_missing_or_duplicate = counts(`
      WITH published AS MATERIALIZED (
        SELECT symbol, command_seq, payload ->> '$.id' AS tradeId, COUNT(*) AS frequency
        FROM exchange_spot_outbox WHERE payload ->> '$.kind' = 'trade'
        GROUP BY symbol, command_seq, tradeId
      )
      SELECT COUNT(*) AS n FROM exchange_spot_trades AS trade
      LEFT JOIN published ON published.symbol = trade.symbol AND published.command_seq = trade.taker_seq
        AND published.tradeId = CAST(trade.id AS TEXT)
      WHERE published.frequency IS NOT 1`);
    invariants.spot_trade_event_mismatch = counts(`
      SELECT COUNT(*) AS n FROM exchange_spot_outbox AS outbox
      LEFT JOIN exchange_spot_trades AS trade ON trade.id = CAST(outbox.payload ->> '$.id' AS INTEGER)
        AND CAST(trade.id AS TEXT) = outbox.payload ->> '$.id'
        AND trade.symbol = outbox.symbol AND trade.taker_seq = outbox.command_seq
      LEFT JOIN exchange_spot_orders AS taker ON taker.seq = trade.taker_seq
      WHERE outbox.payload ->> '$.kind' = 'trade' AND (
        trade.id IS NULL OR taker.seq IS NULL OR
        (outbox.payload ->> '$.price') IS NOT trade.price OR
        (outbox.payload ->> '$.quantity') IS NOT trade.quantity OR
        (outbox.payload ->> '$.executedAt') IS NOT trade.executed_at OR
        (outbox.payload ->> '$.takerSide') IS NOT taker.side OR
        (outbox.payload ->> '$.symbol') IS NOT trade.symbol
      )`);
    const checked = {
      journalRows: counts('SELECT COUNT(*) AS n FROM exchange_spot_journal'),
      balanceRows: counts('SELECT COUNT(*) AS n FROM exchange_spot_balances'),
      orders: counts('SELECT COUNT(*) AS n FROM exchange_spot_orders'),
      trades: counts('SELECT COUNT(*) AS n FROM exchange_spot_trades'),
      outboxEvents: counts('SELECT COUNT(*) AS n FROM exchange_spot_outbox'),
      pendingCommands: counts('SELECT COUNT(*) AS n FROM exchange_spot_commands WHERE result IS NULL'),
    };
    const futures = includeFutures ? reconcileFutures(db, reader as Database) : null;
    const spotJournalHead = includeFutures ? readSpotJournalSnapshot(reader).head : null;
    db.exec('ROLLBACK');
    return {
      ok: Object.values(invariants).every((n) => n === 0) && (futures?.ok ?? true),
      checked, invariantViolations: invariants,
      ...(futures === null ? {} : { futures }),
      ...(spotJournalHead === null ? {} : { spotJournalHead }),
    };
  } finally {
    db.close();
  }
}

function reconcileFutures(db: DatabaseSync, reader: Database) {
  const schema = verifyFuturesBackupSchema(db);
  if (schema === 'ABSENT') return { ok: true, state: 'ABSENT' };
  const record = reader.get<{ rules: string }>('SELECT rules FROM exchange_futures_rules WHERE id = 1');
  if (record === undefined) {
    // Future table names here are verified against the shipped migrations above.
    const tables = reader.all<{ name: string }>(`SELECT name FROM sqlite_schema
      WHERE type = 'table' AND name GLOB 'exchange_futures_*' AND name <> 'exchange_futures_rules'`);
    if (tables.some(({ name }) => reader.get(`SELECT 1 FROM "${name}" LIMIT 1`))) return { ok: false, state: 'MISSING_RULES' };
    return { ok: true, state: 'UNCONFIGURED' };
  }
  if (schema === 'LEGACY') return { ok: false, state: 'UPGRADE_REQUIRED' };
  const worker = new SandboxFuturesSettlement(reader, JSON.parse(record.rules) as FuturesInstrument, { readOnly: true });
  const violations = worker.reconcile().length;
  const pending = reader.get<{ n: number }>('SELECT COUNT(*) AS n FROM exchange_futures_commands WHERE result IS NULL')!.n;
  return { ok: violations === 0, state: 'CHECKED', violations, pending };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const result = reconcile(offlinePath(process.argv.slice(2)));
    process.stdout.write(JSON.stringify(result) + '\n');
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    // Do not leak absolute paths, account IDs, SQL case values or SQLite exception text.
    process.stdout.write(JSON.stringify({ ok: false, error: error instanceof InputError ? error.code : 'unreadable_offline_copy' }) + '\n');
    process.exitCode = 2;
  }
}
