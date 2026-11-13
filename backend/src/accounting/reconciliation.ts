/**
 * Phase 12 — reconciliation: do the books balance?
 *
 * For every asset:
 *   1. Σ users' free balances + all system accounts = 0      (nothing created, nothing lost)
 *   2. RESERVED = Σ reservations of the open orders           (held funds are really held)
 *   3. the running system balances = Σ of the system ledger   (the totals were not edited)
 * and for users (all of them, or a sample on the periodic run):
 *   4. the stored free balance = Σ of the user's ledger; no balance is negative.
 *
 * The check only reads. A mismatch is reported (log, audit trail, ops endpoint) and never «fixed»
 * automatically: a difference in the books is something a person must look at.
 */
import type { Clock } from '../common/clock.ts';
import { Decimal } from '../common/decimal.ts';
import type { Logger } from '../common/logger.ts';
import type { Database } from '../db/database.ts';
import { SYSTEM_ACCOUNTS } from './system-ledger.ts';
import type { SystemAccount, SystemLedger } from './system-ledger.ts';

export interface AssetReconciliation {
  readonly asset: string;
  /** Σ of the users' free balances. */
  readonly usersFree: string;
  /** Σ of the reservations of the open orders. */
  readonly ordersReserved: string;
  readonly system: Readonly<Record<SystemAccount, string>>;
  /** usersFree + Σ system — must be 0. */
  readonly difference: string;
  /** RESERVED − ordersReserved — must be 0. */
  readonly reservedDifference: string;
  readonly ok: boolean;
}

export interface ReconciliationReport {
  readonly ok: boolean;
  readonly checkedAt: number;
  readonly durationMs: number;
  readonly assets: readonly AssetReconciliation[];
  /** System accounts whose running balance differs from the sum of their ledger. */
  readonly systemMismatches: readonly string[];
  readonly users: { readonly checked: number; readonly total: number; readonly mismatched: number; readonly negative: number };
  /** Up to 20 examples, by internal id only. */
  readonly examples: readonly string[];
  /** What the system accounts hold: fees and spread collected, DEMO funds in circulation. */
  readonly totals: { readonly fees: Readonly<Record<string, string>>; readonly spread: Readonly<Record<string, string>>; readonly issued: Readonly<Record<string, string>> };
}

export interface ReconciliationOptions {
  readonly db: Database;
  readonly system: SystemLedger;
  readonly clock: Clock;
  readonly logger: Logger;
  /** Called with every finished report (audit, metrics). */
  readonly onReport?: (report: ReconciliationReport) => void;
}

const add = (map: Map<string, Decimal>, key: string, amount: Decimal): void => {
  map.set(key, (map.get(key) ?? Decimal.ZERO).add(amount));
};

export class ReconciliationService {
  private readonly options: ReconciliationOptions;
  private last: ReconciliationReport | null = null;
  private timer: unknown = null;
  private cursor = '';

  constructor(options: ReconciliationOptions) {
    this.options = options;
  }

  get lastReport(): ReconciliationReport | null {
    return this.last;
  }

  /** Periodic run: the global identities every time, plus the next `sampleUsers` users in turn. */
  start(intervalMs: number, sampleUsers: number): void {
    if (this.timer !== null) return;
    this.timer = this.options.clock.setInterval(() => {
      try {
        this.run({ users: sampleUsers });
      } catch (error) {
        this.options.logger.error('Reconciliation failed to run', { message: error instanceof Error ? error.message : 'unknown' });
      }
    }, intervalMs);
  }

  stop(): void {
    if (this.timer !== null) this.options.clock.clearInterval(this.timer);
    this.timer = null;
  }

  /** `users`: how many users to check in detail ('all' for a full check). */
  run(scope: { users: number | 'all' } = { users: 'all' }): ReconciliationReport {
    const { db, system, clock, logger } = this.options;
    const started = clock.now();
    // One consistent picture: everything is read inside a single transaction.
    const report = db.transaction(() => {
      const usersFree = new Map<string, Decimal>();
      let negative = 0;
      const examples: string[] = [];
      for (const row of db.all<{ user_id: string; asset: string; amount: string }>('SELECT user_id, asset, amount FROM demo_balances')) {
        const amount = Decimal.parse(row.amount);
        add(usersFree, row.asset, amount);
        if (amount.isNegative()) {
          negative += 1;
          if (examples.length < 20) examples.push(`negative balance: ${row.user_id} ${row.asset}`);
        }
      }
      const ordersReserved = new Map<string, Decimal>();
      for (const row of db.all<{ payload: string; locked: string }>("SELECT payload, locked FROM demo_orders WHERE is_open = 1 AND locked != '0'")) {
        const asset = (JSON.parse(row.payload) as { lockedAsset?: string | null }).lockedAsset;
        if (typeof asset === 'string') add(ordersReserved, asset, Decimal.parse(row.locked));
      }
      // Futures simulator: the isolated margin of open positions is reserved too (quote asset).
      for (const row of db.all<{ quote_asset: string; margin: string }>("SELECT quote_asset, margin FROM futures_positions WHERE status = 'OPEN'")) add(ordersReserved, row.quote_asset, Decimal.parse(row.margin));
      const balances = system.balances();
      const assets = new Set<string>([...usersFree.keys(), ...ordersReserved.keys()]);
      for (const byAsset of balances.values()) for (const asset of byAsset.keys()) assets.add(asset);

      const rows: AssetReconciliation[] = [...assets].sort().map((asset) => {
        const sys = Object.fromEntries(SYSTEM_ACCOUNTS.map((a) => [a, balances.get(a)?.get(asset) ?? Decimal.ZERO])) as Record<SystemAccount, Decimal>;
        const free = usersFree.get(asset) ?? Decimal.ZERO;
        const reserved = ordersReserved.get(asset) ?? Decimal.ZERO;
        const difference = SYSTEM_ACCOUNTS.reduce((sum, a) => sum.add(sys[a]), free);
        const reservedDifference = sys.RESERVED.sub(reserved);
        return {
          asset,
          usersFree: free.toString(),
          ordersReserved: reserved.toString(),
          system: Object.fromEntries(SYSTEM_ACCOUNTS.map((a) => [a, sys[a].toString()])) as Record<SystemAccount, string>,
          difference: difference.toString(),
          reservedDifference: reservedDifference.toString(),
          ok: difference.isZero() && reservedDifference.isZero(),
        };
      });

      // The running totals against the ledger they were built from.
      const ledgerSums = new Map<string, Decimal>();
      for (const row of db.all<{ account: string; asset: string; amount: string }>('SELECT account, asset, amount FROM system_ledger')) {
        const key = `${row.account}:${row.asset}`;
        add(ledgerSums, key, Decimal.parse(row.amount));
      }
      const systemMismatches: string[] = [];
      for (const [account, byAsset] of balances) {
        for (const [asset, amount] of byAsset) if (!(ledgerSums.get(`${account}:${asset}`) ?? Decimal.ZERO).eq(amount)) systemMismatches.push(`${account} ${asset}`);
      }

      // Users in detail: the stored balance against the user's own ledger.
      const total = db.get<{ n: number }>('SELECT COUNT(*) AS n FROM demo_accounts')?.n ?? 0;
      const ids =
        scope.users === 'all'
          ? db.all<{ user_id: string }>('SELECT user_id FROM demo_accounts ORDER BY user_id').map((r) => r.user_id)
          : this.nextUsers(scope.users);
      let mismatched = 0;
      for (const id of ids) {
        const sums = new Map<string, Decimal>();
        for (const row of db.all<{ asset: string; amount: string }>('SELECT asset, amount FROM demo_ledger WHERE user_id = ?', id)) add(sums, row.asset, Decimal.parse(row.amount));
        const stored = new Map(db.all<{ asset: string; amount: string }>('SELECT asset, amount FROM demo_balances WHERE user_id = ?', id).map((r) => [r.asset, Decimal.parse(r.amount)] as const));
        for (const asset of new Set([...sums.keys(), ...stored.keys()])) {
          if (!(sums.get(asset) ?? Decimal.ZERO).eq(stored.get(asset) ?? Decimal.ZERO)) {
            mismatched += 1;
            if (examples.length < 20) examples.push(`balance differs from ledger: ${id} ${asset}`);
          }
        }
      }
      const sign = (account: SystemAccount, flip: boolean) => Object.fromEntries([...(balances.get(account) ?? new Map<string, Decimal>())].map(([asset, amount]) => [asset, (flip ? amount.neg() : amount).toString()]));
      const ok = rows.every((r) => r.ok) && systemMismatches.length === 0 && mismatched === 0 && negative === 0;
      return {
        ok,
        checkedAt: started,
        durationMs: 0,
        assets: rows,
        systemMismatches,
        users: { checked: ids.length, total, mismatched, negative },
        examples,
        totals: { fees: sign('FEES', false), spread: sign('SPREAD', false), issued: sign('ISSUANCE', true) },
      } satisfies ReconciliationReport;
    });
    const finished: ReconciliationReport = { ...report, durationMs: Math.max(0, clock.now() - started) };
    this.last = finished;
    if (!finished.ok) logger.error('RECONCILIATION MISMATCH: the books do not balance', { assets: finished.assets.filter((a) => !a.ok).map((a) => `${a.asset}: ${a.difference} / reserved ${a.reservedDifference}`).join('; '), system: finished.systemMismatches.join(', '), users: finished.users.mismatched, negative: finished.users.negative });
    this.options.onReport?.(finished);
    return finished;
  }

  /** The next `count` users after the last checked one, wrapping around. */
  private nextUsers(count: number): string[] {
    const { db } = this.options;
    if (count <= 0) return [];
    let ids = db.all<{ user_id: string }>('SELECT user_id FROM demo_accounts WHERE user_id > ? ORDER BY user_id LIMIT ?', this.cursor, count).map((r) => r.user_id);
    if (ids.length < count) ids = [...ids, ...db.all<{ user_id: string }>('SELECT user_id FROM demo_accounts ORDER BY user_id LIMIT ?', count - ids.length).map((r) => r.user_id).filter((id) => !ids.includes(id))];
    this.cursor = ids[ids.length - 1] ?? '';
    return ids;
  }
}
