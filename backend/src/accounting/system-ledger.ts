/**
 * Phase 12 — the other side of every money movement.
 *
 * Until now the ledger had one side: «the user got +600 USDT». Nothing said where it came from, so
 * there was no way to prove that DEMO funds are neither created nor lost by a bug, and no figure for
 * the fees and the spread VeltriX has collected. Now every user posting has an equal and opposite
 * posting on a SYSTEM account, written in the same transaction:
 *
 *   ISSUANCE  — DEMO funds handed out (start balance, reset) and taken back (reset, deleted account)
 *   RESERVED  — user funds held by open orders (still the users' money, kept apart from free funds)
 *   MARKET    — the simulated counterparty of every fill (the exchange book VeltriX fills against)
 *   SPREAD    — what the VeltriX spread took out of fills
 *   FEES      — commissions
 *
 * The books balance when, for every asset:
 *   Σ users' free balances + ISSUANCE + RESERVED + MARKET + SPREAD + FEES = 0
 * and RESERVED equals the reservations of the open orders. ReconciliationService checks exactly that.
 *
 * System rows hold no user ids: they survive an account reset or deletion (the user's own history is
 * deleted with the account, as before). Everything here is DEMO accounting — no real funds exist.
 */
import type { Clock } from '../common/clock.ts';
import { Decimal } from '../common/decimal.ts';
import type { Logger } from '../common/logger.ts';
import type { DemoLedgerKind } from '../contracts/api-types.ts';
import type { Database } from '../db/database.ts';

export type SystemAccount = 'ISSUANCE' | 'RESERVED' | 'MARKET' | 'SPREAD' | 'FEES';
export const SYSTEM_ACCOUNTS: readonly SystemAccount[] = ['ISSUANCE', 'RESERVED', 'MARKET', 'SPREAD', 'FEES'];

/** Which system account stands on the other side of a user posting. */
const COUNTERPART: Record<DemoLedgerKind, SystemAccount> = {
  INITIAL_DEPOSIT: 'ISSUANCE',
  RESET: 'ISSUANCE',
  ORDER_LOCK: 'RESERVED',
  ORDER_UNLOCK: 'RESERVED',
  TRADE: 'MARKET',
  FEE: 'FEES',
  // Futures simulator: isolated margin is held on RESERVED; PnL is the simulated counterparty's.
  FUTURES_MARGIN: 'RESERVED',
  FUTURES_PNL: 'MARKET',
};

export type SystemEntryKind = DemoLedgerKind | 'SPREAD' | 'BURN' | 'OPENING';

export interface SystemLedgerOptions {
  readonly db: Database;
  readonly clock: Clock;
  readonly logger: Logger;
}

export class SystemLedger {
  private readonly options: SystemLedgerOptions;

  constructor(options: SystemLedgerOptions) {
    this.options = options;
  }

  /** One posting on a system account. Call inside the transaction of the user posting it balances. */
  post(account: SystemAccount, asset: string, amount: Decimal, kind: SystemEntryKind, orderId: string | null, now: number): void {
    if (amount.isZero()) return;
    const { db } = this.options;
    const current = db.get<{ amount: string }>('SELECT amount FROM system_balances WHERE account = ? AND asset = ?', account, asset);
    const next = (current === undefined ? Decimal.ZERO : Decimal.parse(current.amount)).add(amount);
    db.run('INSERT INTO system_ledger (account, asset, amount, kind, order_id, created_at) VALUES (?, ?, ?, ?, ?, ?)', account, asset, amount.toString(), kind, orderId, now);
    db.run('INSERT INTO system_balances (account, asset, amount) VALUES (?, ?, ?) ON CONFLICT(account, asset) DO UPDATE SET amount = excluded.amount', account, asset, next.toString());
  }

  /** The opposite of a user posting, on the account that kind belongs to. */
  mirror(kind: DemoLedgerKind, asset: string, userAmount: Decimal, orderId: string | null, now: number): void {
    this.post(COUNTERPART[kind], asset, userAmount.neg(), kind, orderId, now);
  }

  /** The spread part of a fill moves from the market side to the SPREAD account (system ↔ system). */
  spread(asset: string, amount: Decimal, orderId: string | null, now: number): void {
    if (!amount.isPositive()) return;
    this.post('SPREAD', asset, amount, 'SPREAD', orderId, now);
    this.post('MARKET', asset, amount.neg(), 'SPREAD', orderId, now);
  }

  /**
   * A user's funds cease to exist (reset or deleted account): free funds return to ISSUANCE, and the
   * reservations of the open orders leave RESERVED for ISSUANCE as well.
   */
  burn(free: ReadonlyMap<string, Decimal>, locked: ReadonlyMap<string, Decimal>, now: number): void {
    for (const [asset, amount] of free) this.post('ISSUANCE', asset, amount, 'BURN', null, now);
    for (const [asset, amount] of locked) {
      this.post('RESERVED', asset, amount.neg(), 'BURN', null, now);
      this.post('ISSUANCE', asset, amount, 'BURN', null, now);
    }
  }

  /** account → asset → balance. */
  balances(): Map<SystemAccount, Map<string, Decimal>> {
    const out = new Map<SystemAccount, Map<string, Decimal>>();
    for (const row of this.options.db.all<{ account: SystemAccount; asset: string; amount: string }>('SELECT account, asset, amount FROM system_balances')) {
      const byAsset = out.get(row.account) ?? new Map<string, Decimal>();
      byAsset.set(row.asset, Decimal.parse(row.amount));
      out.set(row.account, byAsset);
    }
    return out;
  }

  /**
   * A database that existed before Phase 12 has user balances but no system side. Once, at start, the
   * books are opened from what is there: RESERVED = the reservations of the open orders, ISSUANCE =
   * minus everything the users hold. History before that moment is not reconstructed (and is not
   * needed for the books to balance from here on).
   */
  ensureOpening(): boolean {
    const { db, clock, logger } = this.options;
    const opened = db.get<{ n: number }>('SELECT COUNT(*) AS n FROM system_ledger')?.n ?? 0;
    if (opened > 0) return false;
    const free = new Map<string, Decimal>();
    for (const row of db.all<{ asset: string; amount: string }>('SELECT asset, amount FROM demo_balances')) free.set(row.asset, (free.get(row.asset) ?? Decimal.ZERO).add(Decimal.parse(row.amount)));
    const locked = new Map<string, Decimal>();
    for (const row of db.all<{ payload: string; locked: string }>("SELECT payload, locked FROM demo_orders WHERE is_open = 1 AND locked != '0'")) {
      const asset = (JSON.parse(row.payload) as { lockedAsset?: string | null }).lockedAsset;
      if (typeof asset === 'string') locked.set(asset, (locked.get(asset) ?? Decimal.ZERO).add(Decimal.parse(row.locked)));
    }
    if (free.size === 0 && locked.size === 0) return false;
    const now = clock.now();
    db.transaction(() => {
      for (const [asset, amount] of free) this.post('ISSUANCE', asset, amount.neg(), 'OPENING', null, now);
      for (const [asset, amount] of locked) {
        this.post('RESERVED', asset, amount, 'OPENING', null, now);
        this.post('ISSUANCE', asset, amount.neg(), 'OPENING', null, now);
      }
    });
    logger.info('System books opened from the existing balances', { assets: free.size, reservedAssets: locked.size });
    return true;
  }
}
