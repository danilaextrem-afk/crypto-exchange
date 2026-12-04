/**
 * Shared helpers of the database check (db-check.ts and its worker threads / child processes):
 * a real DemoLedger + SystemLedger + ReconciliationService on a real SQLite file, a deep order book.
 */
import { ReconciliationService } from '../src/accounting/reconciliation.ts';
import { SystemLedger } from '../src/accounting/system-ledger.ts';
import { ManualClock } from '../src/common/clock.ts';
import { Decimal } from '../src/common/decimal.ts';
import { silentLogger } from '../src/common/logger.ts';
import { Database } from '../src/db/database.ts';
import { openDatabase } from '../src/db/database.ts';
import { DemoLedger } from '../src/demo-trading/demo-ledger.ts';
import type { PairDirectory } from '../src/demo-trading/demo-ledger.ts';
import { demoConfig, market, StubPair } from '../tests/ledger-harness.ts';

export interface Stack {
  readonly db: Database;
  readonly ledger: DemoLedger;
  readonly system: SystemLedger;
  readonly reconciliation: ReconciliationService;
  readonly clock: ManualClock;
  readonly directory: PairDirectory;
}

/** Opens `path` (migrating if needed) and builds the trading stack on it. `idPrefix` keeps ids unique across processes. */
export function openStack(path: string, idPrefix: string, migrateFirst = true): Stack {
  const clock = new ManualClock();
  const db = migrateFirst ? openDatabase(path) : new Database(path);
  const pair = new StubPair(clock);
  // A deep book: every market order fills completely.
  pair.asks = [{ price: Decimal.parse('60000.50'), size: Decimal.parse('1000000') }];
  pair.bids = [{ price: Decimal.parse('60000.00'), size: Decimal.parse('1000000') }];
  const directory: PairDirectory = { get: (symbol) => (symbol === 'BTCUSDT' ? pair : undefined), defaultPair: pair, symbols: () => ['BTCUSDT'] };
  let n = 0;
  const system = new SystemLedger({ db, clock, logger: silentLogger });
  const ledger = new DemoLedger({
    db,
    config: demoConfig({ maxOpenOrders: 50, maxNotional: Decimal.parse('1000000') }),
    quoteAsset: 'USDT',
    pairs: directory,
    clock,
    logger: silentLogger,
    idFactory: () => `${idPrefix}${++n}`,
    accounting: system,
  });
  const reconciliation = new ReconciliationService({ db, system, clock, logger: silentLogger });
  return { db, ledger, system, reconciliation, clock, directory };
}

export function addUsers(db: Database, prefix: string, count: number): string[] {
  const ids: string[] = [];
  db.transaction(() => {
    for (let i = 0; i < count; i++) {
      const id = `${prefix}${i}`;
      db.run("INSERT INTO users (id, email, display_name, password_hash, created_at, updated_at, password_changed_at) VALUES (?, ?, 'T', 'x', 0, 0, 0)", id, `${id}@example.com`);
      ids.push(id);
    }
  });
  return ids;
}

/** One market order of 0.001 BTC; BUY on even counters, SELL on odd ones, so balances stay positive. */
export function marketOrder(ledger: DemoLedger, userId: string, tag: string, counter: number): void {
  ledger.placeOrder(userId, market(`${tag}-${counter}`, counter % 2 === 0 ? 'BUY' : 'SELL', '0.001'));
}

export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length * p) / 100))] ?? 0;
}

export interface Stats {
  readonly n: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly maxMs: number;
}

export function stats(samplesMs: readonly number[]): Stats {
  const s = [...samplesMs].sort((a, b) => a - b);
  const r = (x: number) => Math.round(x * 1000) / 1000;
  return { n: s.length, p50Ms: r(percentile(s, 50)), p95Ms: r(percentile(s, 95)), p99Ms: r(percentile(s, 99)), maxMs: r(s[s.length - 1] ?? 0) };
}

export const nowMs = (): number => Number(process.hrtime.bigint()) / 1e6;

export function isBusy(error: unknown): boolean {
  const e = error as { errcode?: number; code?: string; message?: string };
  return e.errcode === 5 || e.errcode === 6 || /database is locked|SQLITE_BUSY/i.test(e.message ?? '');
}
