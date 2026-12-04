import { AppError, ErrorCodes } from '../common/errors.ts';
import type { Database } from '../db/database.ts';
import type { CandleInterval } from '../contracts/api-types.ts';
import { isSpotSequence, SpotCommandConflict, SpotCommandQueue, SpotQueueFull } from './spot-command-queue.ts';
import type { SpotCommand } from './spot-command-queue.ts';
import { SpotLedger } from './spot-ledger.ts';
import { SpotSettlement } from './spot-settlement.ts';
import type { SpotInstrument } from './spot-settlement.ts';
import type { SpotSide, SpotTif } from './spot-match.ts';
import { readSpotCandles, readSpotMarketEvents, readSpotTrades } from './spot-market-history.ts';

export type SpotOrderStatus = 'OPEN' | 'PARTIALLY_FILLED' | 'FILLED' | 'CANCELLED';
export function isSpotOrderStatus(value: string): value is SpotOrderStatus {
  return value === 'OPEN' || value === 'PARTIALLY_FILLED' || value === 'FILLED' || value === 'CANCELLED';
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
  private readonly db: Database;
  private readonly now: () => number;
  private readonly queue: SpotCommandQueue;
  private readonly ledger: SpotLedger;

  constructor(db: Database, instrument: SpotInstrument, now: () => number) {
    this.db = db;
    this.now = now;
    this.settlement = new SpotSettlement(db, instrument, now);
    this.queue = new SpotCommandQueue(db, now);
    this.ledger = new SpotLedger(db);
  }

  /** Called in the same transaction that creates the sandbox user's account. */
  fund(userId: string): void {
    const { symbol, base, quote } = this.settlement.market();
    this.ledger.issueSandbox(`signup:${userId}:${symbol}:base`, userId, base, '1');
    this.ledger.issueSandbox(`signup:${userId}:${symbol}:quote`, userId, quote, '10000');
  }

  balances(userId: string) {
    const { base, quote } = this.settlement.market();
    return this.db.transaction(() => ({
      balances: [base, quote].map((asset) => ({
        account: 'spot' as const,
        asset,
        available: this.ledger.balance({ accountId: userId, bucket: 'AVAILABLE' }, asset),
        locked: this.ledger.balance({ accountId: userId, bucket: 'LOCKED' }, asset),
      })),
      serverTime: this.now(),
    }));
  }

  enqueue(userId: string, key: string, command: SpotCommand) {
    if (command.symbol !== this.settlement.market().symbol) {
      throw new AppError(ErrorCodes.UNKNOWN_SYMBOL, 'Unknown independent spot market', 404);
    }
    try {
      return this.db.transaction(() => {
        // The account could have changed while HTTP was reading the request body.
        const account = this.db.get<{ suspended_at: number | null }>('SELECT suspended_at FROM users WHERE id = ?', userId);
        if (account === undefined) throw new AppError(ErrorCodes.UNAUTHORIZED, 'Account no longer exists', 401);
        if (account.suspended_at !== null) throw new AppError(ErrorCodes.ACCOUNT_SUSPENDED, 'Account is suspended', 403);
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

  marketEvents(after: string, limit: number) {
    return readSpotMarketEvents(this.db, this.settlement.market().symbol, after, limit);
  }

  orders(userId: string, before: string | null, limit: number, status: SpotOrderStatus | null) {
    const { symbol } = this.settlement.market();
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
       WHERE o.account_id = ? AND o.symbol = ? AND o.seq <= ?
         AND (? IS NULL OR status = ?)
       ORDER BY o.seq DESC LIMIT ?`,
      userId, symbol, newest, status, status, limit + 1,
    );
    const items = rows.slice(0, limit);
    return { items, nextCursor: rows.length > limit ? items.at(-1)!.id : null };
  }

  getOrder(userId: string, id: string): SpotOrder {
    const notFound = () => new AppError(ErrorCodes.NOT_FOUND, 'Order not found', 404);
    if (!isSpotSequence(id)) throw notFound();
    const { symbol } = this.settlement.market();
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
       JOIN exchange_spot_commands c ON c.seq = o.seq WHERE o.account_id = ? AND o.symbol = ? AND o.seq = ?`,
      userId, symbol, BigInt(id),
    );
    if (order === undefined) throw notFound();
    return order;
  }

  executions(userId: string, before: string | null, limit: number) {
    const { symbol, base, quote } = this.settlement.market();
    const newest = before === null ? 9223372036854775807n : BigInt(before) - 1n;
    const rows = this.db.all<{
      id: string; orderId: string; symbol: string; side: 'BUY' | 'SELL'; role: 'maker' | 'taker';
      price: string; quantity: string; fee: string; feeAsset: string; executedAt: number;
    }>(
      `SELECT CAST(t.id AS TEXT) AS id, CAST(o.seq AS TEXT) AS orderId, t.symbol, o.side,
         CASE WHEN t.maker_seq = o.seq THEN 'maker' ELSE 'taker' END AS role,
         t.price, t.quantity, CASE WHEN t.maker_seq = o.seq THEN t.maker_fee ELSE t.taker_fee END AS fee,
         CASE WHEN o.side = 'BUY' THEN ? ELSE ? END AS feeAsset, t.executed_at AS executedAt
       FROM exchange_spot_orders o
       JOIN exchange_spot_trades t ON t.maker_seq = o.seq OR t.taker_seq = o.seq
       WHERE o.account_id = ? AND t.symbol = ? AND t.id <= ?
       ORDER BY t.id DESC LIMIT ?`,
      base, quote, userId, symbol, newest, limit + 1,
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
    for (let count = 0; count < 16; count += 1) {
      if (this.settlement.processNext() === null) break;
    }
  }
}
