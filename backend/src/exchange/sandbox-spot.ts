import { Decimal } from '../common/decimal.ts';
import { AppError, ErrorCodes } from '../common/errors.ts';
import type { Database } from '../db/database.ts';
import type { CandleInterval } from '../contracts/api-types.ts';
import { isSpotSequence, SPOT_PENDING_LIMITS, SpotCommandConflict, SpotCommandQueue, SpotQueueFull } from './spot-command-queue.ts';
import type { SpotCommand } from './spot-command-queue.ts';
import { readSpotAccountingEvidence } from './spot-accounting-evidence.ts';
import { SpotLedger } from './spot-ledger.ts';
import { SpotSettlement } from './spot-settlement.ts';
import type { SpotInstrument } from './spot-settlement.ts';
import type { SpotSide, SpotTif } from './spot-match.ts';
import { readSpotCandles, readSpotMarketEvents, readSpotTrades } from './spot-market-history.ts';
import { sandboxScopeOpen, type SandboxHaltSource } from '../safety/sandbox-halt.ts';

const PORTFOLIO_DAY_MS = 86_400_000;
const PORTFOLIO_RETENTION_DAYS = 90;
const PORTFOLIO_AUTO_BATCH = 16;
const PORTFOLIO_AUTO_RETRY_MS = 5 * 60_000;

export type SpotOrderStatus = 'OPEN' | 'PARTIALLY_FILLED' | 'FILLED' | 'CANCELLED';
export function isSpotOrderStatus(value: string): value is SpotOrderStatus {
  return value === 'OPEN' || value === 'PARTIALLY_FILLED' || value === 'FILLED' || value === 'CANCELLED';
}

export interface SpotExecutionFilter {
  symbol?: string;
  side?: SpotSide;
  role?: 'maker' | 'taker';
}

interface SpotOrder {
  id: string;
  symbol: string;
  side: SpotSide;
  type: 'LIMIT';
  limitPrice: string;
  quantity: string;
  filledQuantity: string;
  remainingQuantity: string;
  cancelledQuantity: string;
  timeInForce: SpotTif;
  status: SpotOrderStatus;
  createdAt: number;
  updatedAt: number;
}

/** Entry point for the local sandbox app. Its ledger and matching engine have no external venue. */
export class SandboxSpot {
  readonly settlement: SpotSettlement;
  private readonly settlements: readonly SpotSettlement[];
  private readonly bySymbol: ReadonlyMap<string, SpotSettlement>;
  private readonly symbols: readonly string[];
  private readonly slots: string;
  private nextMarket = 0;
  private readonly db: Database;
  private readonly now: () => number;
  private readonly queue: SpotCommandQueue;
  private readonly ledger: SpotLedger;
  private readonly haltSource: SandboxHaltSource | undefined;

  constructor(db: Database, instrument: SpotInstrument | readonly SpotInstrument[], now: () => number,
    haltSource?: SandboxHaltSource) {
    this.db = db;
    this.now = now;
    this.haltSource = haltSource;
    const instruments = Array.isArray(instrument) ? instrument : [instrument as SpotInstrument];
    const quote = instruments[0]?.quote;
    if (instruments.length < 1 || instruments.length > 8 ||
        instruments.some((i) => i.quote !== quote) ||
        new Set(instruments.map((i) => i.symbol)).size !== instruments.length ||
        new Set(instruments.map((i) => i.base)).size !== instruments.length) {
      throw new RangeError('Sandbox requires 1–8 unique base assets sharing one quote asset');
    }
    // Persist either every configured instrument or none if one is invalid.
    this.settlements = db.transaction(() => instruments.map((i) => new SpotSettlement(db, i, now)));
    this.settlement = this.settlements[0]!;
    this.bySymbol = new Map(this.settlements.map((s) => [s.market().symbol, s]));
    this.symbols = [...this.bySymbol.keys()];
    this.slots = this.symbols.map(() => '?').join(', ');
    this.queue = new SpotCommandQueue(db, now);
    this.ledger = new SpotLedger(db);
  }

  markets() {
    return this.settlements.map((s) => s.market());
  }

  tradingOpen(): boolean {
    return sandboxScopeOpen(this.haltSource, 'TRADING');
  }

  findSettlement(symbol: string): SpotSettlement | undefined {
    return this.bySymbol.get(symbol);
  }

  getSettlement(symbol: string): SpotSettlement {
    const settlement = this.findSettlement(symbol);
    if (!settlement) throw new AppError(ErrorCodes.UNKNOWN_SYMBOL, 'Unknown independent spot market', 404);
    return settlement;
  }

  /** Resolve against the caller's original placement, including commands still pending. */
  cancelSymbol(userId: string, id: string, key: string): string {
    const prior = this.db.get<{ symbol: string }>(
      "SELECT symbol FROM exchange_spot_commands WHERE account_id = ? AND idempotency_key = ? AND payload ->> '$.kind' = 'cancel' AND payload ->> '$.orderId' = ?",
      userId, key, id,
    );
    if (prior && this.bySymbol.has(prior.symbol)) return prior.symbol;
    const row = this.db.get<{ symbol: string }>(
      "SELECT symbol FROM exchange_spot_commands WHERE seq = ? AND account_id = ? AND payload ->> '$.kind' = 'place'",
      id, userId,
    );
    return row && this.bySymbol.has(row.symbol) ? row.symbol : this.settlement.market().symbol;
  }

  /** Called in the same transaction that creates the sandbox user's account. */
  fund(userId: string): void {
    const { symbol, quote } = this.settlement.market();
    this.db.transaction(() => {
      if (!sandboxScopeOpen(this.haltSource, 'DEPOSITS')) {
        throw new AppError(ErrorCodes.UPSTREAM_UNAVAILABLE, 'Sandbox deposits are halted', 503);
      }
      for (const market of this.markets()) {
        this.ledger.issueSandbox(`signup:${userId}:${market.symbol}:base`, userId, market.base, '1');
      }
      // Registration runs once per user. Shared quote funds are issued only once.
      this.ledger.issueSandbox(`signup:${userId}:${symbol}:quote`, userId, quote, '10000');
    });
  }

  balances(userId: string) {
    const { quote } = this.settlement.market();
    const assets = [...this.markets().map((m) => m.base), quote];
    return this.db.transaction(() => ({
      balances: assets.map((asset) => ({
        account: 'spot' as const,
        asset,
        available: this.ledger.balance({ accountId: userId, bucket: 'AVAILABLE' }, asset),
        locked: this.ledger.balance({ accountId: userId, bucket: 'LOCKED' }, asset),
      })),
      serverTime: this.now(),
    }));
  }

  private portfolioMarks() {
    return {
      quoteAsset: this.settlement.market().quote,
      marks: this.markets().map(market => {
        // Latest committed fill, using the (symbol, id) index. Resting orders are not prices.
        const trade = this.db.get<{ price: string; executedAt: number }>(
          'SELECT price, executed_at AS executedAt FROM exchange_spot_trades WHERE symbol = ? ORDER BY id DESC LIMIT 1',
          market.symbol,
        );
        return { symbol: market.symbol, base: market.base, price: trade?.price ?? null, executedAt: trade?.executedAt ?? null };
      }),
    };
  }

  /** One consistent, caller-owned read for the private account panel. */
  accountView(userId: string, limit: number) {
    return this.db.transaction(() => ({
      ...this.balances(userId),
      orders: this.orders(userId, null, limit, null),
      valuation: this.portfolioMarks(),
    }));
  }

  /** Caller-scoped, read-only FIFO evidence; HTTP callers enforce authentication and read limits. */
  accountingEvidence(userId: string, symbol: string) {
    return this.db.transaction(() => {
      this.assertPortfolioUser(userId);
      return readSpotAccountingEvidence(this.db, userId, this.markets(), symbol, this.now);
    });
  }

  private portfolioScope(): string {
    return JSON.stringify(this.markets().map(market => market.symbol).sort());
  }

  private readPortfolioHistory(userId: string, serverTime: number) {
    const quoteAsset = this.settlement.market().quote;
    const day = Math.floor(serverTime / PORTFOLIO_DAY_MS);
    const items = this.db.all<{ day: number; capturedAt: number; subtotal: string; unpriced: number }>(
      `SELECT day, captured_at AS capturedAt, subtotal, unpriced FROM exchange_spot_portfolio_snapshots
       WHERE user_id = ? AND quote_asset = ? AND market_scope = ? AND day BETWEEN ? AND ?
         AND captured_at <= ? ORDER BY day ASC LIMIT 90`,
      userId, quoteAsset, this.portfolioScope(), Math.max(0, day - PORTFOLIO_RETENTION_DAYS + 1), day, serverTime,
    );
    const autoCapture = this.db.get('SELECT 1 FROM exchange_spot_portfolio_auto WHERE user_id = ?', userId) !== undefined;
    return { quoteAsset, serverTime, items, autoCapture };
  }

  portfolioHistory(userId: string) {
    return this.db.transaction(() => this.readPortfolioHistory(userId, this.now()));
  }

  private recordPortfolioSnapshot(userId: string, observedAt?: number): number {
    const { balances, serverTime: balanceTime } = this.balances(userId);
    const serverTime = observedAt ?? balanceTime;
    const { quoteAsset, marks } = this.portfolioMarks();
    const byBase = new Map(marks.map(mark => [mark.base, mark]));
    let subtotal = Decimal.ZERO;
    let unpriced = 0;
    for (const balance of balances) {
      const quantity = Decimal.parse(balance.available).add(Decimal.parse(balance.locked));
      if (balance.asset === quoteAsset) { subtotal = subtotal.add(quantity); continue; }
      if (quantity.isZero()) continue;
      const mark = byBase.get(balance.asset);
      if (!mark || mark.price === null || mark.executedAt === null ||
          mark.executedAt > serverTime || serverTime - mark.executedAt > PORTFOLIO_DAY_MS) {
        unpriced++;
      } else {
        subtotal = subtotal.add(quantity.mul(Decimal.parse(mark.price)));
      }
    }
    const day = Math.floor(serverTime / PORTFOLIO_DAY_MS);
    // One latest observed capture per UTC day. A backward clock cannot overwrite a later observation.
    this.db.run(`INSERT INTO exchange_spot_portfolio_snapshots(user_id, day, captured_at, quote_asset, market_scope, subtotal, unpriced)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, day) DO UPDATE SET captured_at=excluded.captured_at,
        quote_asset=excluded.quote_asset, market_scope=excluded.market_scope, subtotal=excluded.subtotal, unpriced=excluded.unpriced
      WHERE excluded.captured_at >= exchange_spot_portfolio_snapshots.captured_at`,
      userId, day, serverTime, quoteAsset, this.portfolioScope(), subtotal.toString(), unpriced);
    // Bound storage per account even after clock/configuration changes.
    this.db.run(`DELETE FROM exchange_spot_portfolio_snapshots WHERE user_id = ? AND day NOT IN
      (SELECT day FROM exchange_spot_portfolio_snapshots WHERE user_id = ? ORDER BY day DESC LIMIT 90)`, userId, userId);
    return serverTime;
  }

  private assertPortfolioUser(userId: string): void {
    const user = this.db.get<{ suspended_at: number | null }>('SELECT suspended_at FROM users WHERE id = ?', userId);
    if (!user) throw new AppError(ErrorCodes.UNAUTHORIZED, 'Account no longer exists', 401);
    if (user.suspended_at !== null) throw new AppError(ErrorCodes.ACCOUNT_SUSPENDED, 'Account is suspended', 403);
  }

  /** Explicit snapshot capture. Server-side only; never accept balances, prices, dates or owner from the client. */
  capturePortfolioSnapshot(userId: string) {
    return this.db.transaction(() => {
      this.assertPortfolioUser(userId);
      return this.readPortfolioHistory(userId, this.recordPortfolioSnapshot(userId));
    });
  }

  /** Opt-in only; repeated enable calls do not reset the durable schedule. */
  setPortfolioAutoCapture(userId: string, enabled: boolean) {
    return this.db.transaction(() => {
      this.assertPortfolioUser(userId);
      const now = this.now();
      if (enabled) {
        this.db.run('INSERT INTO exchange_spot_portfolio_auto(user_id, next_due_at) VALUES (?, ?) ON CONFLICT(user_id) DO NOTHING', userId, now);
      } else {
        this.db.run('DELETE FROM exchange_spot_portfolio_auto WHERE user_id = ?', userId);
      }
      return this.readPortfolioHistory(userId, now);
    });
  }

  /**
   * A bounded, indexed scheduler: one atomic observation + due-date advance per opted-in user.
   * It writes only today's observation, not invented missed days. Manual captures win for that day.
   * A failed account is deferred so it cannot starve other due accounts.
   */
  processPortfolioAutoCaptureBatch(onError: () => void = () => {}): number {
    const now = this.now();
    const due = this.db.all<{ user_id: string }>(
      'SELECT user_id FROM exchange_spot_portfolio_auto WHERE next_due_at <= ? ORDER BY next_due_at, user_id LIMIT ?',
      now, PORTFOLIO_AUTO_BATCH,
    );
    let captured = 0;
    for (const { user_id: userId } of due) {
      try {
        const wrote = this.db.transaction(() => {
          // Recheck opt-in and privacy immediately before writing against one observed time.
          const observedAt = this.now();
          const day = Math.floor(observedAt / PORTFOLIO_DAY_MS);
          const user = this.db.get<{ suspended_at: number | null; settings: string | null }>(
            `SELECT u.suspended_at, s.data AS settings FROM exchange_spot_portfolio_auto a
             JOIN users u ON u.id = a.user_id LEFT JOIN user_settings s ON s.user_id = u.id
             WHERE a.user_id = ? AND a.next_due_at <= ?`, userId, observedAt);
          if (!user) return false;
          let visible = user.settings === null;
          if (user.settings !== null) {
            try {
              const settings = JSON.parse(user.settings) as { hideBalances?: unknown } | null;
              visible = settings !== null && typeof settings === 'object' && !Array.isArray(settings) &&
                (settings.hideBalances === undefined || settings.hideBalances === false);
            } catch { visible = false; }
          }
          const already = this.db.get(
            'SELECT 1 FROM exchange_spot_portfolio_snapshots WHERE user_id = ? AND day = ? AND market_scope = ? AND quote_asset = ?',
            userId, day, this.portfolioScope(), this.settlement.market().quote);
          const shouldCapture = user.suspended_at === null && visible && !already;
          if (shouldCapture) this.recordPortfolioSnapshot(userId, observedAt);
          const followingDay = Math.min(8.64e15, (day + 1) * PORTFOLIO_DAY_MS);
          this.db.run('UPDATE exchange_spot_portfolio_auto SET next_due_at = ? WHERE user_id = ?', followingDay, userId);
          return shouldCapture;
        });
        if (wrote) captured++;
      } catch {
        // Keep the transaction rolled back, and retry the failing account later.
        this.db.run('UPDATE exchange_spot_portfolio_auto SET next_due_at = ? WHERE user_id = ? AND next_due_at <= ?',
          Math.min(8.64e15, now + PORTFOLIO_AUTO_RETRY_MS), userId, now);
        onError();
      }
    }
    return captured;
  }

  enqueue(userId: string, key: string, command: SpotCommand) {
    this.getSettlement(command.symbol);
    try {
      return this.db.transaction(() => {
        // The account could have changed while HTTP was reading the request body.
        const account = this.db.get<{ suspended_at: number | null }>('SELECT suspended_at FROM users WHERE id = ?', userId);
        if (account === undefined) throw new AppError(ErrorCodes.UNAUTHORIZED, 'Account no longer exists', 401);
        if (account.suspended_at !== null) throw new AppError(ErrorCodes.ACCOUNT_SUSPENDED, 'Account is suspended', 403);
        const tradingOpen = this.tradingOpen();
        const prior = (!tradingOpen || this.symbols.length > 1) && this.db.get(
          'SELECT 1 FROM exchange_spot_commands WHERE account_id = ? AND idempotency_key = ?', userId, key,
        );
        if (!tradingOpen && !prior) {
          throw new AppError(ErrorCodes.UPSTREAM_UNAVAILABLE, 'Sandbox trading is halted', 503);
        }
        // Preserve the original per-account admission bound across all active markets.
        // Replays must still succeed when the queue is full.
        if (this.symbols.length > 1 && !prior) {
          const limit = command.kind === 'cancel' ? SPOT_PENDING_LIMITS.accountWithCancelReserve : SPOT_PENDING_LIMITS.account;
          if (this.db.get(
            `SELECT 1 FROM exchange_spot_commands INDEXED BY exchange_spot_commands_pending
             WHERE symbol IN (${this.slots}) AND result IS NULL AND account_id = ? LIMIT 1 OFFSET ?`,
            ...this.symbols, userId, limit - 1,
          )) throw new SpotQueueFull('account');
        }
        return this.queue.enqueue(userId, key, command, true);
      });
    } catch (error) {
      if (error instanceof SpotCommandConflict) throw new AppError(ErrorCodes.IDEMPOTENCY_CONFLICT, error.message, 409);
      if (error instanceof SpotQueueFull) throw new AppError(ErrorCodes.RATE_LIMITED, error.message, 429, { retryAfterMs: 1000, scope: error.scope });
      throw error;
    }
  }

  getCommand(userId: string, sequence: string) {
    const command = this.queue.get(userId, sequence);
    if (command === null) throw new AppError(ErrorCodes.NOT_FOUND, 'Spot command not found', 404);
    return command;
  }

  trades(symbol: string, before: string | null, limit: number) {
    return readSpotTrades(this.db, symbol, before, limit);
  }

  candles(symbol: string, interval: CandleInterval, from: number, until: number) {
    return readSpotCandles(this.db, symbol, interval, from, until);
  }

  marketEvents(after: string, limit: number, symbol = this.settlement.market().symbol) {
    this.getSettlement(symbol);
    return readSpotMarketEvents(this.db, symbol, after, limit);
  }

  orders(userId: string, before: string | null, limit: number, status: SpotOrderStatus | null) {
    const newest = before === null ? 9223372036854775807n : BigInt(before) - 1n;
    const rows = this.db.all<SpotOrder>(
      `SELECT CAST(o.seq AS TEXT) AS id, o.symbol, o.side, 'LIMIT' AS type,
         o.price AS limitPrice, o.quantity, o.filled AS filledQuantity,
         o.resting AS remainingQuantity, o.cancelled AS cancelledQuantity,
         c.payload ->> '$.tif' AS timeInForce,
         CASE WHEN o.resting <> '0' AND o.filled = '0' THEN 'OPEN'
              WHEN o.resting <> '0' THEN 'PARTIALLY_FILLED'
              WHEN o.cancelled <> '0' THEN 'CANCELLED'
              ELSE 'FILLED' END AS status,
         o.created_at AS createdAt, o.updated_at AS updatedAt
       FROM exchange_spot_orders o
       JOIN exchange_spot_commands c ON c.seq = o.seq
       WHERE o.account_id = ? AND o.symbol IN (${this.slots}) AND o.seq <= ?
         AND (? IS NULL OR status = ?)
       ORDER BY o.seq DESC LIMIT ?`,
      userId, ...this.symbols, newest, status, status, limit + 1,
    );
    const items = rows.slice(0, limit);
    return { items, nextCursor: rows.length > limit ? items.at(-1)!.id : null };
  }

  getOrder(userId: string, id: string): SpotOrder {
    const notFound = () => new AppError(ErrorCodes.NOT_FOUND, 'Order not found', 404);
    if (!isSpotSequence(id)) throw notFound();
    // Keep detail and list fields aligned; the HTTP tests compare their wire records.
    const order = this.db.get<SpotOrder>(
      `SELECT CAST(o.seq AS TEXT) AS id, o.symbol, o.side, 'LIMIT' AS type,
         o.price AS limitPrice, o.quantity, o.filled AS filledQuantity,
         o.resting AS remainingQuantity, o.cancelled AS cancelledQuantity,
         c.payload ->> '$.tif' AS timeInForce,
         CASE WHEN o.resting <> '0' AND o.filled = '0' THEN 'OPEN'
              WHEN o.resting <> '0' THEN 'PARTIALLY_FILLED'
              WHEN o.cancelled <> '0' THEN 'CANCELLED'
              ELSE 'FILLED' END AS status,
         o.created_at AS createdAt, o.updated_at AS updatedAt
       FROM exchange_spot_orders o
       JOIN exchange_spot_commands c ON c.seq = o.seq WHERE o.account_id = ? AND o.symbol IN (${this.slots}) AND o.seq = ?`,
      userId, ...this.symbols, BigInt(id),
    );
    if (order === undefined) throw notFound();
    return order;
  }

  executions(userId: string, before: string | null, limit: number, filter: SpotExecutionFilter = {}) {
    const clauses: string[] = [];
    const values: string[] = [];
    if (filter.symbol !== undefined) { this.getSettlement(filter.symbol); clauses.push('t.symbol = ?'); values.push(filter.symbol); }
    if (filter.side !== undefined) { clauses.push('o.side = ?'); values.push(filter.side); }
    if (filter.role !== undefined) { clauses.push(filter.role === 'maker' ? 't.maker_seq = o.seq' : 't.taker_seq = o.seq'); }
    const conditions = clauses.length ? ' AND ' + clauses.join(' AND ') : '';
    const newest = before === null ? 9223372036854775807n : BigInt(before) - 1n;
    const rows = this.db.all<{
      id: string; orderId: string; symbol: string; side: 'BUY' | 'SELL'; role: 'maker' | 'taker';
      price: string; quantity: string; fee: string; feeAsset: string; executedAt: number;
    }>(
      `SELECT CAST(t.id AS TEXT) AS id, CAST(o.seq AS TEXT) AS orderId, t.symbol, o.side,
         CASE WHEN t.maker_seq = o.seq THEN 'maker' ELSE 'taker' END AS role,
         t.price, t.quantity, CASE WHEN t.maker_seq = o.seq THEN t.maker_fee ELSE t.taker_fee END AS fee,
         CASE WHEN o.side = 'BUY' THEN i.rules ->> '$.base' ELSE i.rules ->> '$.quote' END AS feeAsset, t.executed_at AS executedAt
       FROM exchange_spot_orders o
       JOIN exchange_spot_trades t ON t.maker_seq = o.seq OR t.taker_seq = o.seq
       JOIN exchange_spot_instruments i ON i.symbol = t.symbol
       WHERE o.account_id = ? AND t.symbol IN (${this.slots}) AND t.id <= ?${conditions}
       ORDER BY t.id DESC LIMIT ?`,
      userId, ...this.symbols, newest, ...values, limit + 1,
    );
    const items = rows.slice(0, limit);
    return { items, nextCursor: rows.length > limit ? items.at(-1)!.id : null };
  }

  assertAccountCanDelete(userId: string): void {
    const pending = this.db.get(
      'SELECT 1 FROM exchange_spot_commands WHERE account_id = ? AND result IS NULL LIMIT 1', userId,
    );
    const resting = this.db.get(
      "SELECT 1 FROM exchange_spot_orders WHERE account_id = ? AND resting <> '0' LIMIT 1", userId,
    );
    if (pending || resting) throw new AppError(ErrorCodes.LIMIT_REACHED, 'Resolve pending spot commands and cancel open orders first', 409);
  }

  processBatch(): void {
    // Bound the time spent on synchronous SQLite before yielding to the HTTP server.
    let processed = 0;
    let empty = 0;
    while (processed < 16 && empty < this.settlements.length) {
      if (!this.tradingOpen()) return;
      const settlement = this.settlements[this.nextMarket]!;
      this.nextMarket = (this.nextMarket + 1) % this.settlements.length;
      if (settlement.processNext() === null) empty++;
      else { processed++; empty = 0; }
    }
  }
}
