import { randomUUID } from 'node:crypto';
import type { Clock } from '../common/clock.ts';
import type { SystemLedger } from '../accounting/system-ledger.ts';
import { Decimal } from '../common/decimal.ts';
import { AppError, ErrorCodes } from '../common/errors.ts';
import type { Logger } from '../common/logger.ts';
import type { DemoConfig, PairConfig, PairRules } from '../config/config.ts';
import type {
  DemoAccount,
  DemoBalance,
  DemoLedgerEntry,
  DemoLedgerKind,
  DemoOrder,
  DemoTrade,
  OrderSide,
  OrderType,
  Page,
  RejectReason,
} from '../contracts/api-types.ts';
import type { Database } from '../db/database.ts';
import type { ExecutionContext, QuoteFailure } from '../spread-engine/quote-service.ts';
import type { SpreadEngine } from '../spread-engine/spread-engine.ts';
import { applyFillToPosition, planExecution } from './execution.ts';
import { TYPE_LABEL, isConditional, slippageBound, triggerFor, triggerHit, waitingForTrigger, watchedPrice, wakeOf } from './conditional.ts';
import type { Conditional, Trigger } from './conditional.ts';
import type { PositionState } from './execution.ts';

/** What the ledger needs from a tradable pair. Implemented by market-hub PairRuntime. */
export interface PairExecution {
  readonly config: PairConfig;
  readonly rules: PairRules;
  readonly spread: SpreadEngine;
  getExecutionContext(): ExecutionContext | QuoteFailure;
}

export interface PairDirectory {
  get(symbol: string): PairExecution | undefined;
  readonly defaultPair: PairExecution;
  symbols(): string[];
}

export interface PlaceOrderInput {
  readonly clientOrderId: string;
  /** null = the default (first configured) pair, for clients written before multi-pair support. */
  readonly symbol: string | null;
  readonly side: OrderSide;
  readonly quantity: Decimal;
  readonly maxSlippagePercent: Decimal | null;
  /** Phase 5. Omitted = MARKET (clients written before limit orders). */
  readonly type?: OrderType;
  /** Required for LIMIT and STOP_LIMIT. */
  readonly limitPrice?: Decimal | null;
  /** Required for STOP_MARKET, STOP_LIMIT and TAKE_PROFIT (Phase 11). */
  readonly stopPrice?: Decimal | null;
  /** LIMIT only (final release): good till this time; null/omitted = good till cancelled. */
  readonly expiresAt?: number | null;
}

/** OCO (Phase 11): a LIMIT leg and a stop leg sharing one reservation. */
export interface PlaceOcoInput {
  readonly clientOrderId: string;
  readonly symbol: string | null;
  readonly side: OrderSide;
  readonly quantity: Decimal;
  readonly maxSlippagePercent: Decimal | null;
  readonly limitPrice: Decimal;
  readonly stopPrice: Decimal;
  /** Given → the stop leg is STOP_LIMIT at this price; omitted → STOP_MARKET. */
  readonly stopLimitPrice: Decimal | null;
}

export interface PlaceOcoOutcome {
  readonly ocoGroupId: string;
  readonly orders: DemoOrder[];
  readonly replayed: boolean;
  readonly balances: DemoBalance[];
}

interface RestingSpec {
  readonly clientOrderId: string;
  readonly fingerprint: string;
  readonly side: OrderSide;
  readonly type: OrderType;
  readonly quantity: Decimal;
  readonly limitPrice: Decimal;
  readonly stopPrice: Decimal | null;
  readonly trigger: Trigger | null;
  readonly ocoGroupId: string | null;
  /** Price the reservation is computed at (BUY); defaults to limitPrice. */
  readonly reservePrice?: Decimal;
  /** false → this leg holds no reservation (the second OCO leg). */
  readonly reserve?: boolean;
  /** STOP_MARKET / TAKE_PROFIT: the slippage bound the limit was computed with. */
  readonly slippage?: Decimal;
}

export interface PlaceOrderOutcome {
  readonly order: DemoOrder;
  readonly replayed: boolean;
  readonly balances: DemoBalance[];
}

export interface LedgerEvents {
  /** Runs inside the order transaction; throwing aborts the whole order. */
  onOrderExecuted?(userId: string, order: DemoOrder): void;
  /** A conditional order reached its stop (Phase 11); runs inside the transaction. */
  onOrderTriggered?(userId: string, order: DemoOrder): void;
}

export interface PositionRow extends PositionState {
  readonly asset: string;
}

interface Options {
  /** Phase 12: the system side of every posting (double entry). Optional for older tests. */
  readonly accounting?: SystemLedger;
  readonly db: Database;
  readonly config: DemoConfig;
  readonly quoteAsset: string;
  readonly pairs: PairDirectory;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly idFactory?: () => string;
  readonly events?: LedgerEvents;
}

const D = (text: string): Decimal => Decimal.parse(text);

/**
 * DEMO trading ledger stored in SQLite. Nothing here talks to an exchange and no real money moves.
 *
 * Every order runs in ONE database transaction (BEGIN IMMEDIATE): the idempotency check, the funds
 * check, balance changes, ledger entries, position update, the order, its trades and the fill
 * notification are committed together or not at all. The whole method is synchronous, so requests
 * of the same process can never interleave inside it; the write lock covers other processes.
 * Validation errors and unavailable market data abort before anything is written, so the same
 * clientOrderId can be retried.
 */
/** Relative margin of the wake pre-filter (doubles); the exact comparison on decimals follows it. */
const WAKE_MARGIN = 1e-9;
/** Final release: limits of a LIMIT order's expiresAt (good-till-date). */
const MIN_EXPIRY_MS = 60_000;
const MAX_EXPIRY_MS = 90 * 86_400_000;

/**
 * Phase 12: the open orders of one pair whose wake level the price has reached — four range searches on
 * demo_orders_wake, in placement order. A crossing DOWN wakes when the level is at or above the price,
 * UP when it is at or below. Constant text; every value is bound (no SQL built from strings).
 */
const WAKE_DOWN = 'SELECT seq, order_id, user_id, payload FROM demo_orders INDEXED BY demo_orders_wake WHERE is_open = 1 AND symbol = ? AND side = ? AND wake_dir = ? AND wake_price >= ?';
const WAKE_UP = 'SELECT seq, order_id, user_id, payload FROM demo_orders INDEXED BY demo_orders_wake WHERE is_open = 1 AND symbol = ? AND side = ? AND wake_dir = ? AND wake_price <= ?';
export const WAKE_QUERY = `${WAKE_DOWN} UNION ALL ${WAKE_UP} UNION ALL ${WAKE_UP} UNION ALL ${WAKE_DOWN} ORDER BY seq ASC`;

export class DemoLedger {
  private readonly options: Options;
  private readonly newId: () => string;
  private events: LedgerEvents;

  constructor(options: Options) {
    this.options = options;
    this.newId = options.idFactory ?? (() => randomUUID());
    this.events = options.events ?? {};
  }

  setEvents(events: LedgerEvents): void {
    this.events = events;
  }

  /** Creates the demo account with its initial virtual balance if it does not exist yet. */
  ensureAccount(userId: string): void {
    const { db, clock } = this.options;
    if (db.get('SELECT 1 AS x FROM demo_accounts WHERE user_id = ?', userId) !== undefined) return;
    db.transaction(() => {
      const now = clock.now();
      db.run('INSERT INTO demo_accounts (user_id, created_at, reset_at) VALUES (?, ?, NULL)', userId, now);
      this.writeInitialBalance(userId, 'INITIAL_DEPOSIT', now);
    });
  }

  getAccount(userId: string): DemoAccount {
    this.ensureAccount(userId);
    const row = this.options.db.get<{ created_at: number; reset_at: number | null }>('SELECT created_at, reset_at FROM demo_accounts WHERE user_id = ?', userId);
    return {
      mode: 'DEMO',
      accountId: userId,
      quoteAsset: this.options.quoteAsset,
      initialBalance: this.options.config.initialQuoteBalance.toString(),
      balances: this.balanceViews(userId),
      createdAt: Number(row?.created_at ?? 0),
      resetAt: row?.reset_at === null || row?.reset_at === undefined ? null : Number(row.reset_at),
    };
  }

  /** Free balance per asset (only assets that have a row). */
  balances(userId: string): Map<string, Decimal> {
    const rows = this.options.db.all<{ asset: string; amount: string }>('SELECT asset, amount FROM demo_balances WHERE user_id = ?', userId);
    return new Map(rows.map((r) => [r.asset, D(r.amount)]));
  }

  positions(userId: string): PositionRow[] {
    return this.options.db
      .all<{ asset: string; quantity: string; cost_basis: string; realized_pnl: string }>(
        'SELECT asset, quantity, cost_basis, realized_pnl FROM demo_positions WHERE user_id = ? ORDER BY asset',
        userId,
      )
      .map((r) => ({ asset: r.asset, quantity: D(r.quantity), costBasis: D(r.cost_basis), realizedPnl: D(r.realized_pnl) }));
  }

  /** Market or limit order (Phase 5); conditional orders (Phase 11). */
  placeOrder(userId: string, input: PlaceOrderInput): PlaceOrderOutcome {
    const type = input.type ?? 'MARKET';
    const outcome = type === 'LIMIT' ? this.placeLimitOrder(userId, input) : isConditional(type) ? this.placeConditionalOrder(userId, input, type) : this.placeMarketOrder(userId, input);
    // One shape for every order (the Phase 11 fields too), the same as a replay returns.
    return { ...outcome, order: normalizeOrder(outcome.order) };
  }

  private pairOf(symbol: string | null): PairExecution {
    const { pairs } = this.options;
    const pair = symbol === null ? pairs.defaultPair : pairs.get(symbol);
    if (pair === undefined) throw new AppError(ErrorCodes.UNKNOWN_SYMBOL, `Unknown symbol. Available: ${pairs.symbols().join(', ')}`, 400, { symbols: pairs.symbols() });
    return pair;
  }

  private checkPrice(field: string, price: Decimal, pair: PairExecution, reference: Decimal): void {
    const { config } = this.options;
    if (!price.isPositive()) throw new AppError(ErrorCodes.INVALID_PRICE, `${field} must be positive`, 400, { field });
    if (!price.isMultipleOf(pair.rules.tickSize)) throw new AppError(ErrorCodes.INVALID_PRICE, `${field} must be a multiple of ${pair.rules.tickSize.toString()}`, 400, { field, tickSize: pair.rules.tickSize.toString() });
    const band = config.limitPriceBandPercent.percentOf(reference);
    if (price.gt(reference.add(band)) || price.lt(reference.sub(band))) {
      throw new AppError(ErrorCodes.INVALID_PRICE, `${field} must be within ${config.limitPriceBandPercent.toString()}% of the current price`, 400, { field, min: reference.sub(band).toString(), max: reference.add(band).toString() });
    }
  }

  private liveContext(pair: PairExecution) {
    const context = pair.getExecutionContext();
    if (!context.ok) throw new AppError(ErrorCodes.MARKET_DATA_UNAVAILABLE, 'Market data is not available right now; order not accepted', 503, { reason: context.reason, symbol: pair.config.symbol });
    return context;
  }

  /** Replay of a known clientOrderId, or null. Must run inside the transaction. */
  private replay(userId: string, clientOrderId: string, fingerprint: string): DemoOrder | null {
    const known = this.options.db.get<{ fingerprint: string; payload: string }>('SELECT fingerprint, payload FROM demo_orders WHERE user_id = ? AND client_order_id = ?', userId, clientOrderId);
    if (known === undefined) return null;
    if (known.fingerprint !== fingerprint) throw new AppError(ErrorCodes.IDEMPOTENCY_CONFLICT, 'clientOrderId was already used with different parameters', 409, { clientOrderId });
    return normalizeOrder(JSON.parse(known.payload) as DemoOrder);
  }

  private checkOpenSlots(userId: string, needed: number): void {
    const { db, config } = this.options;
    const openCount = Number(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM demo_orders WHERE user_id = ? AND is_open = 1', userId)?.n ?? 0);
    if (openCount + needed > config.maxOpenOrders) {
      throw new AppError(ErrorCodes.LIMIT_REACHED, `At most ${config.maxOpenOrders} open orders; cancel one first`, 409, { maxOpenOrders: config.maxOpenOrders });
    }
  }

  /**
   * Inserts a resting order (Phase 11 conditional orders and OCO legs): checks the notional bounds and
   * the free balance, reserves the funds (unless `reserve: false`) and stores the order. A failed check
   * stores a REJECTED order and changes no balance. Must run inside the transaction.
   */
  private insertResting(userId: string, pair: PairExecution, context: Extract<ReturnType<PairExecution['getExecutionContext']>, { ok: true }>, spec: RestingSpec, now: number): DemoOrder {
    const { db, config, quoteAsset } = this.options;
    const precision = config.quotePrecision;
    const buy = spec.side === 'BUY';
    const baseAsset = pair.config.baseAsset;
    const notional = spec.quantity.mul(spec.reservePrice ?? spec.limitPrice).roundToScale(precision, 'ceil');
    const reserveAmount = buy ? notional.add(notional.percentOf(config.feePercent).roundToScale(precision, 'ceil')) : spec.quantity;
    const lockedAsset = buy ? quoteAsset : baseAsset;
    const free = this.balances(userId).get(lockedAsset) ?? Decimal.ZERO;
    const holds = spec.reserve !== false;
    let reject: RejectReason | null = null;
    const atLimit = spec.quantity.mul(spec.limitPrice);
    if (atLimit.lt(config.minNotional)) reject = 'BELOW_MIN_NOTIONAL';
    else if (atLimit.gt(config.maxNotional)) reject = 'ABOVE_MAX_NOTIONAL';
    else if (holds && free.lt(reserveAmount)) reject = 'INSUFFICIENT_FUNDS';
    const orderId = `demo_ord_${this.newId()}`;
    const conditional = isConditional(spec.type);
    const order: DemoOrder = {
      orderId,
      clientOrderId: spec.clientOrderId,
      mode: 'DEMO',
      symbol: pair.config.symbol,
      baseAsset,
      quoteAsset,
      side: spec.side,
      type: spec.type,
      limitPrice: spec.limitPrice.toString(),
      stopPrice: spec.stopPrice?.toString() ?? null,
      trigger: spec.trigger,
      triggered: !conditional,
      triggeredAt: null,
      ocoGroupId: spec.ocoGroupId,
      open: reject === null,
      lockedAmount: reject === null && holds ? reserveAmount.toString() : '0',
      lockedAsset,
      updatedAt: now,
      status: reject === null ? 'NEW' : 'REJECTED',
      rejectReason: reject,
      requestedQuantity: spec.quantity.toString(),
      filledQuantity: '0',
      remainingQuantity: spec.quantity.toString(),
      averagePrice: null,
      notional: '0',
      fee: '0',
      feeAsset: quoteAsset,
      spreadCost: '0',
      marketNotional: '0',
      baseDelta: '0',
      quoteDelta: '0',
      maxSlippagePercent: spec.slippage?.toString() ?? '0',
      executedQuote: { bid: context.quote.bid.toString(), ask: context.quote.ask.toString(), rawBid: context.quote.rawBid.toString(), rawAsk: context.quote.rawAsk.toString(), updateId: context.quote.updateId },
      note: reject !== null ? 'DEMO order rejected; no balances were changed.' : conditional ? `DEMO ${TYPE_LABEL[spec.type]} заявка ждёт цену срабатывания ${spec.stopPrice?.toString() ?? ''}.` : null,
      fills: [],
      createdAt: now,
    };
    if (reject === null && holds) {
      this.setBalance(userId, lockedAsset, free.sub(reserveAmount));
      this.setLocked(userId, lockedAsset, this.lockedOf(userId, lockedAsset).add(reserveAmount));
      this.ledgerEntry(userId, 'ORDER_LOCK', lockedAsset, reserveAmount.neg(), free.sub(reserveAmount), orderId, now);
    }
    db.run(
      `INSERT INTO demo_orders (order_id, user_id, client_order_id, fingerprint, symbol, side, status, payload, created_at, order_type, is_open, locked)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      orderId,
      userId,
      spec.clientOrderId,
      spec.fingerprint,
      order.symbol,
      spec.side,
      order.status,
      JSON.stringify(order),
      now,
      spec.type,
      order.open ? 1 : 0,
      order.lockedAmount,
    );
    this.indexWake(order);
    return order;
  }

  /** STOP_MARKET (Stop Loss), STOP_LIMIT, TAKE_PROFIT: stored and reserved now, executed on the trigger. */
  placeConditionalOrder(userId: string, input: PlaceOrderInput, type: Conditional): PlaceOrderOutcome {
    const { db, config, clock } = this.options;
    this.ensureAccount(userId);
    const pair = this.pairOf(input.symbol);
    const stop = input.stopPrice ?? null;
    if (stop === null) throw new AppError(ErrorCodes.INVALID_PRICE, `stopPrice is required for ${type} orders`, 400);
    if (type === 'STOP_LIMIT' && (input.limitPrice ?? null) === null) throw new AppError(ErrorCodes.INVALID_PRICE, 'limitPrice is required for STOP_LIMIT orders', 400);
    if (type !== 'STOP_LIMIT' && input.limitPrice !== undefined && input.limitPrice !== null) throw new AppError(ErrorCodes.INVALID_REQUEST, `limitPrice is not used by ${type} orders`, 400);
    if (type === 'STOP_LIMIT' && input.maxSlippagePercent !== null) throw new AppError(ErrorCodes.INVALID_REQUEST, 'maxSlippagePercent is not used by STOP_LIMIT orders: the limit price is the bound', 400);
    const slippage = input.maxSlippagePercent ?? config.defaultMaxSlippagePercent;
    if (!slippage.isPositive() || slippage.gt(config.maxSlippagePercentLimit)) {
      throw new AppError(ErrorCodes.INVALID_REQUEST, `maxSlippagePercent must be above 0 and at most ${config.maxSlippagePercentLimit.toString()}`, 400);
    }
    const fingerprint = `${pair.config.symbol}|${input.side}|${input.quantity.toString()}|${type}|${stop.toString()}|${input.limitPrice?.toString() ?? ''}|${type === 'STOP_LIMIT' ? '' : slippage.toString()}`;
    return db.transaction(() => {
      const known = this.replay(userId, input.clientOrderId, fingerprint);
      if (known !== null) return { order: known, replayed: true, balances: this.balanceViews(userId) };
      this.validateQuantity(input.quantity, pair.rules);
      const context = this.liveContext(pair);
      const current = watchedPrice(input.side, context.quote);
      this.checkPrice('stopPrice', stop, pair, current);
      const trigger = triggerFor(type, input.side, stop, current);
      const limit = type === 'STOP_LIMIT' ? (input.limitPrice as Decimal) : slippageBound(input.side, stop, slippage, pair.rules.tickSize);
      if (type === 'STOP_LIMIT') this.checkPrice('limitPrice', limit, pair, stop);
      this.checkOpenSlots(userId, 1);
      const order = this.insertResting(userId, pair, context, { clientOrderId: input.clientOrderId, fingerprint, side: input.side, type, quantity: input.quantity, limitPrice: limit, stopPrice: stop, trigger, ocoGroupId: null, ...(type === 'STOP_LIMIT' ? {} : { slippage }) }, clock.now());
      return { order, replayed: false, balances: this.balanceViews(userId) };
    });
  }

  /**
   * OCO: SELL — take profit at limitPrice (above the price) or stop at stopPrice (below); BUY — the
   * reverse. One reservation for both legs (held by the LIMIT leg; it moves to the stop leg when that
   * triggers). The first leg that fills or triggers cancels the other; cancelling one cancels both.
   */
  placeOcoOrder(userId: string, input: PlaceOcoInput): PlaceOcoOutcome {
    const { db, config, clock } = this.options;
    this.ensureAccount(userId);
    const pair = this.pairOf(input.symbol);
    const slippage = input.maxSlippagePercent ?? config.defaultMaxSlippagePercent;
    if (input.stopLimitPrice !== null && input.maxSlippagePercent !== null) throw new AppError(ErrorCodes.INVALID_REQUEST, 'maxSlippagePercent is not used when stopLimitPrice is given', 400);
    if (!slippage.isPositive() || slippage.gt(config.maxSlippagePercentLimit)) {
      throw new AppError(ErrorCodes.INVALID_REQUEST, `maxSlippagePercent must be above 0 and at most ${config.maxSlippagePercentLimit.toString()}`, 400);
    }
    const stopType: Conditional = input.stopLimitPrice === null ? 'STOP_MARKET' : 'STOP_LIMIT';
    const fingerprint = `${pair.config.symbol}|${input.side}|${input.quantity.toString()}|OCO|${input.limitPrice.toString()}|${input.stopPrice.toString()}|${input.stopLimitPrice?.toString() ?? ''}|${stopType === 'STOP_MARKET' ? slippage.toString() : ''}`;
    const stopLegId = `${input.clientOrderId}-stop`;
    const legs = (groupId: string) =>
      db
        .all<{ payload: string }>('SELECT payload FROM demo_orders WHERE user_id = ? AND client_order_id IN (?, ?) ORDER BY seq', userId, input.clientOrderId, stopLegId)
        .map((r) => normalizeOrder(JSON.parse(r.payload) as DemoOrder))
        .filter((o) => o.ocoGroupId === groupId || groupId === '');
    return db.transaction(() => {
      const known = this.replay(userId, input.clientOrderId, fingerprint);
      if (known !== null) {
        const both = legs('');
        return { ocoGroupId: known.ocoGroupId ?? '', orders: both, replayed: true, balances: this.balanceViews(userId) };
      }
      if (input.clientOrderId.length > 59) throw new AppError(ErrorCodes.INVALID_REQUEST, 'clientOrderId of an OCO must be at most 59 characters (the stop leg adds "-stop")', 400);
      this.validateQuantity(input.quantity, pair.rules);
      const context = this.liveContext(pair);
      const current = watchedPrice(input.side, context.quote);
      this.checkPrice('limitPrice', input.limitPrice, pair, current);
      this.checkPrice('stopPrice', input.stopPrice, pair, current);
      const sell = input.side === 'SELL';
      // SELL: profit above, stop below. BUY: buy cheaper below, or stop above (breakout).
      if (sell ? !(input.limitPrice.gt(current) && input.stopPrice.lt(current)) : !(input.limitPrice.lt(current) && input.stopPrice.gt(current))) {
        throw new AppError(ErrorCodes.INVALID_PRICE, sell ? `OCO SELL needs limitPrice above and stopPrice below the current price ${current.toString()}` : `OCO BUY needs limitPrice below and stopPrice above the current price ${current.toString()}`, 400, { current: current.toString() });
      }
      const stopLimit = input.stopLimitPrice ?? slippageBound(input.side, input.stopPrice, slippage, pair.rules.tickSize);
      if (input.stopLimitPrice !== null) this.checkPrice('stopLimitPrice', stopLimit, pair, input.stopPrice);
      this.checkOpenSlots(userId, 2);
      const groupId = `demo_oco_${this.newId()}`;
      const now = clock.now();
      // The reservation covers the more expensive leg (BUY: the stop side; SELL: the same base amount).
      const reservePrice = sell || input.limitPrice.gt(stopLimit) ? input.limitPrice : stopLimit;
      const limitLeg = this.insertResting(userId, pair, context, { clientOrderId: input.clientOrderId, fingerprint, side: input.side, type: 'LIMIT', quantity: input.quantity, limitPrice: input.limitPrice, stopPrice: null, trigger: null, ocoGroupId: groupId, reservePrice }, now);
      if (limitLeg.status === 'REJECTED') {
        return { ocoGroupId: groupId, orders: [limitLeg], replayed: false, balances: this.balanceViews(userId) };
      }
      const trigger = sell ? 'DOWN' : 'UP';
      const stopLeg = this.insertResting(userId, pair, context, { clientOrderId: `${input.clientOrderId}-stop`, fingerprint: `${fingerprint}|stop`, side: input.side, type: stopType, quantity: input.quantity, limitPrice: stopLimit, stopPrice: input.stopPrice, trigger, ocoGroupId: groupId, reserve: false, ...(stopType === 'STOP_MARKET' ? { slippage } : {}) }, now);
      if (stopLeg.status === 'REJECTED') {
        // Never leave half an OCO: without its stop the limit leg is cancelled and the funds return.
        this.releaseLock(userId, limitLeg, now);
        const cancelled: DemoOrder = { ...limitLeg, status: 'CANCELLED', open: false, lockedAmount: '0', note: `DEMO OCO cancelled: the stop leg was rejected (${stopLeg.rejectReason ?? ''}).` };
        this.saveOrder(userId, cancelled);
        return { ocoGroupId: groupId, orders: [cancelled, stopLeg], replayed: false, balances: this.balanceViews(userId) };
      }
      return { ocoGroupId: groupId, orders: [limitLeg, stopLeg], replayed: false, balances: this.balanceViews(userId) };
    });
  }

  placeMarketOrder(userId: string, input: PlaceOrderInput): PlaceOrderOutcome {
    if (input.limitPrice !== undefined && input.limitPrice !== null) throw new AppError(ErrorCodes.INVALID_REQUEST, 'limitPrice is only allowed for LIMIT orders', 400);
    const { db, config, clock, pairs, quoteAsset, logger } = this.options;
    this.ensureAccount(userId);
    const pair = input.symbol === null ? pairs.defaultPair : pairs.get(input.symbol);
    if (pair === undefined) {
      throw new AppError(ErrorCodes.UNKNOWN_SYMBOL, `Unknown symbol. Available: ${pairs.symbols().join(', ')}`, 400, { symbols: pairs.symbols() });
    }
    const symbol = pair.config.symbol;
    const baseAsset = pair.config.baseAsset;
    const slippage = input.maxSlippagePercent ?? config.defaultMaxSlippagePercent;
    const fingerprint = `${symbol}|${input.side}|${input.quantity.toString()}|${slippage.toString()}`;

    return db.transaction(() => {
      // 1) Replay protection: the same clientOrderId never executes twice.
      const known = db.get<{ fingerprint: string; payload: string }>(
        'SELECT fingerprint, payload FROM demo_orders WHERE user_id = ? AND client_order_id = ?',
        userId,
        input.clientOrderId,
      );
      if (known !== undefined) {
        if (known.fingerprint !== fingerprint) {
          throw new AppError(ErrorCodes.IDEMPOTENCY_CONFLICT, 'clientOrderId was already used with different parameters', 409, {
            clientOrderId: input.clientOrderId,
          });
        }
        return { order: normalizeOrder(JSON.parse(known.payload) as DemoOrder), replayed: true, balances: this.balanceViews(userId) };
      }

      // 2) Static validation (aborts the transaction: nothing recorded, the key stays usable).
      this.validateQuantity(input.quantity, pair.rules);
      if (!slippage.isPositive() || slippage.gt(config.maxSlippagePercentLimit)) {
        throw new AppError(ErrorCodes.INVALID_REQUEST, `maxSlippagePercent must be > 0 and <= ${config.maxSlippagePercentLimit.toString()}`, 400);
      }

      // 3) Market data must be live and sane. Transient: not recorded, retry is allowed.
      const context = pair.getExecutionContext();
      if (!context.ok) {
        throw new AppError(ErrorCodes.MARKET_DATA_UNAVAILABLE, 'Market data is not available right now; order not accepted', 503, {
          reason: context.reason,
          symbol,
        });
      }

      // 4) Plan (pure).
      const precision = config.quotePrecision;
      const plan = planExecution({
        side: input.side,
        quantity: input.quantity,
        rawLevels: input.side === 'BUY' ? context.rawAsks : context.rawBids,
        slippagePercent: slippage,
        spread: pair.spread,
        qtyStep: pair.rules.qtyStep,
        precision,
      });
      const fee = plan.notional.percentOf(config.feePercent).roundToScale(precision, 'ceil');
      const balances = this.balances(userId);
      const baseBalance = balances.get(baseAsset) ?? Decimal.ZERO;
      const quoteBalance = balances.get(quoteAsset) ?? Decimal.ZERO;

      let reject: RejectReason | null = null;
      if (plan.filledQuantity.isZero()) reject = 'NO_LIQUIDITY';
      else if (plan.notional.lt(config.minNotional)) reject = 'BELOW_MIN_NOTIONAL';
      else if (plan.notional.gt(config.maxNotional)) reject = 'ABOVE_MAX_NOTIONAL';
      else if (input.side === 'BUY' ? quoteBalance.lt(plan.notional.add(fee)) : baseBalance.lt(input.quantity)) reject = 'INSUFFICIENT_FUNDS';

      const now = clock.now();
      const orderId = `demo_ord_${this.newId()}`;
      const rejected = reject !== null;
      const filled = rejected ? Decimal.ZERO : plan.filledQuantity;
      const notional = rejected ? Decimal.ZERO : plan.notional;
      const orderFee = rejected ? Decimal.ZERO : fee;
      const buy = input.side === 'BUY';
      const baseDelta = rejected ? Decimal.ZERO : buy ? filled : filled.neg();
      const quoteDelta = rejected ? Decimal.ZERO : buy ? notional.add(orderFee).neg() : notional.sub(orderFee);
      const fills: DemoTrade[] = rejected
        ? []
        : plan.fills.map((fill) => ({
            tradeId: `demo_trd_${this.newId()}`,
            orderId,
            mode: 'DEMO' as const,
            symbol,
            side: input.side,
            quantity: fill.quantity.toString(),
            price: fill.price.toString(),
            marketPrice: fill.rawPrice.toString(),
            notional: fill.notional.toString(),
            spreadCost: fill.spreadCost.toString(),
            createdAt: now,
          }));
      const partial = !rejected && filled.lt(input.quantity);
      const order: DemoOrder = {
        orderId,
        clientOrderId: input.clientOrderId,
        mode: 'DEMO',
        symbol,
        baseAsset,
        quoteAsset,
        side: input.side,
        type: 'MARKET',
        limitPrice: null,
        stopPrice: null,
        trigger: null,
        triggered: true,
        triggeredAt: null,
        ocoGroupId: null,
        open: false,
        lockedAmount: '0',
        lockedAsset: input.side === 'BUY' ? quoteAsset : baseAsset,
        updatedAt: now,
        status: rejected ? 'REJECTED' : partial ? 'PARTIALLY_FILLED' : 'FILLED',
        rejectReason: reject,
        requestedQuantity: input.quantity.toString(),
        filledQuantity: filled.toString(),
        remainingQuantity: rejected ? input.quantity.toString() : input.quantity.sub(filled).toString(),
        averagePrice: rejected || filled.isZero() ? null : notional.div(filled, precision, 'half-up').toString(),
        notional: notional.toString(),
        fee: orderFee.toString(),
        feeAsset: quoteAsset,
        spreadCost: (rejected ? Decimal.ZERO : plan.spreadCost).toString(),
        marketNotional: (rejected ? Decimal.ZERO : plan.marketNotional).toString(),
        baseDelta: baseDelta.toString(),
        quoteDelta: quoteDelta.toString(),
        maxSlippagePercent: slippage.toString(),
        executedQuote: {
          bid: context.quote.bid.toString(),
          ask: context.quote.ask.toString(),
          rawBid: context.quote.rawBid.toString(),
          rawAsk: context.quote.rawAsk.toString(),
          updateId: context.quote.updateId,
        },
        note: rejected
          ? 'DEMO order rejected; no balances were changed.'
          : partial
            ? 'DEMO order partially filled; the unfilled remainder was cancelled (not enough liquidity within the slippage limit).'
            : null,
        fills,
        createdAt: now,
      };

      // 5) Commit (same transaction).
      if (!rejected) {
        const nextBase = baseBalance.add(baseDelta);
        const nextQuote = quoteBalance.add(quoteDelta);
        if (nextBase.isNegative() || nextQuote.isNegative()) {
          // Unreachable if the checks above are right; protects "balances never go negative".
          logger.error('Balance invariant violated; order aborted', { userId });
          throw new AppError(ErrorCodes.INTERNAL_ERROR, 'Internal error', 500);
        }
        const tradeAmount = buy ? notional.neg() : notional;
        const quoteAfterTrade = quoteBalance.add(tradeAmount);
        this.setBalance(userId, baseAsset, nextBase);
        this.setBalance(userId, quoteAsset, nextQuote);
        this.ledgerEntry(userId, 'TRADE', baseAsset, baseDelta, nextBase, orderId, now);
        this.ledgerEntry(userId, 'TRADE', quoteAsset, tradeAmount, quoteAfterTrade, orderId, now);
        if (orderFee.isPositive()) this.ledgerEntry(userId, 'FEE', quoteAsset, orderFee.neg(), nextQuote, orderId, now);
        this.options.accounting?.spread(quoteAsset, plan.spreadCost, orderId, now);
        const position = this.position(userId, baseAsset);
        const next = applyFillToPosition(position, { side: input.side, quantity: filled, notional, fee: orderFee }, precision);
        db.run(
          `INSERT INTO demo_positions (user_id, asset, quantity, cost_basis, realized_pnl, updated_at) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(user_id, asset) DO UPDATE SET quantity = excluded.quantity, cost_basis = excluded.cost_basis,
           realized_pnl = excluded.realized_pnl, updated_at = excluded.updated_at`,
          userId,
          baseAsset,
          next.quantity.toString(),
          next.costBasis.toString(),
          next.realizedPnl.toString(),
          now,
        );
      }
      db.run(
        'INSERT INTO demo_orders (order_id, user_id, client_order_id, fingerprint, symbol, side, status, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        orderId,
        userId,
        input.clientOrderId,
        fingerprint,
        symbol,
        input.side,
        order.status,
        JSON.stringify(order),
        now,
      );
      for (const trade of fills) {
        db.run(
          'INSERT INTO demo_trades (trade_id, order_id, user_id, symbol, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          trade.tradeId,
          orderId,
          userId,
          symbol,
          JSON.stringify(trade),
          now,
        );
      }
      this.events.onOrderExecuted?.(userId, order);
      return { order, replayed: false, balances: this.balanceViews(userId) };
    });
  }

  getOrder(userId: string, orderId: string): DemoOrder | null {
    const row = this.options.db.get<{ payload: string }>('SELECT payload FROM demo_orders WHERE user_id = ? AND order_id = ?', userId, orderId);
    return row === undefined ? null : normalizeOrder(JSON.parse(row.payload) as DemoOrder);
  }

  listOrders(userId: string, query: { limit: number; before: number | null; symbol: string | null }): Page<DemoOrder> {
    return this.page<DemoOrder>('demo_orders', userId, query, (row) => normalizeOrder(JSON.parse(row.payload as string) as DemoOrder));
  }

  listTrades(userId: string, query: { limit: number; before: number | null; symbol: string | null }): Page<DemoTrade> {
    return this.page<DemoTrade>('demo_trades', userId, query, (row) => JSON.parse(row.payload as string) as DemoTrade);
  }

  listLedger(userId: string, query: { limit: number; before: number | null }): Page<DemoLedgerEntry> {
    return this.page<DemoLedgerEntry>('demo_ledger', userId, { ...query, symbol: null }, (row) => ({
      entryId: String(row.entry_id),
      mode: 'DEMO',
      kind: row.kind as DemoLedgerKind,
      asset: String(row.asset),
      amount: String(row.amount),
      balanceAfter: String(row.balance_after),
      orderId: row.order_id === null ? null : String(row.order_id),
      createdAt: Number(row.created_at),
    }));
  }

  /** Starts the demo account over: history, positions and balances are erased, the initial balance is credited again. */
  resetAccount(userId: string): DemoAccount {
    const { db, clock } = this.options;
    this.ensureAccount(userId);
    db.transaction(() => {
      const now = clock.now();
      this.burnFunds(userId, now);
      for (const table of ['demo_trades', 'demo_orders', 'demo_ledger', 'demo_positions', 'demo_balances', 'demo_equity_snapshots', 'futures_positions', 'futures_requests']) {
        db.run(`DELETE FROM ${table} WHERE user_id = ?`, userId);
      }
      db.run('UPDATE demo_accounts SET reset_at = ? WHERE user_id = ?', now, userId);
      this.writeInitialBalance(userId, 'RESET', now);
    });
    return this.getAccount(userId);
  }

  /**
   * Phase 12: the user's DEMO funds are about to be deleted (reset, account deletion): the system side
   * takes them back, so the books still balance. Call inside the transaction that deletes the rows.
   */
  burnFunds(userId: string, now: number = this.options.clock.now()): void {
    const { accounting, db } = this.options;
    if (accounting === undefined) return;
    const free = new Map<string, Decimal>();
    for (const row of db.all<{ asset: string; amount: string }>('SELECT asset, amount FROM demo_balances WHERE user_id = ?', userId)) free.set(row.asset, Decimal.parse(row.amount));
    const locked = new Map<string, Decimal>();
    for (const row of db.all<{ payload: string; locked: string }>("SELECT payload, locked FROM demo_orders WHERE user_id = ? AND is_open = 1 AND locked != '0'", userId)) {
      const asset = (JSON.parse(row.payload) as DemoOrder).lockedAsset;
      if (asset !== null && asset !== undefined) locked.set(asset, (locked.get(asset) ?? Decimal.ZERO).add(Decimal.parse(row.locked)));
    }
    // Futures simulator: the margin held by open positions is reserved funds too.
    for (const row of db.all<{ quote_asset: string; margin: string }>("SELECT quote_asset, margin FROM futures_positions WHERE user_id = ? AND status = 'OPEN'", userId)) {
      locked.set(row.quote_asset, (locked.get(row.quote_asset) ?? Decimal.ZERO).add(Decimal.parse(row.margin)));
    }
    accounting.burn(free, locked, now);
  }

  // ================================================================ limit orders (Phase 5)

  /**
   * A DEMO limit order. Funds are reserved (moved from free to locked) at placement: quote with the
   * fee for BUY, base for SELL. The order fills against the live book only at prices no worse than
   * the limit (VeltriX prices, spread included): immediately for the marketable part, later by
   * matchOpenOrders() when the price comes. Each fill is paid from the reservation; the rest returns
   * when the order is filled or cancelled. Everything for one step happens in ONE transaction.
   */
  placeLimitOrder(userId: string, input: PlaceOrderInput): PlaceOrderOutcome {
    const { db, config, clock, pairs, quoteAsset } = this.options;
    this.ensureAccount(userId);
    const pair = input.symbol === null ? pairs.defaultPair : pairs.get(input.symbol);
    if (pair === undefined) {
      throw new AppError(ErrorCodes.UNKNOWN_SYMBOL, `Unknown symbol. Available: ${pairs.symbols().join(', ')}`, 400, { symbols: pairs.symbols() });
    }
    if (input.maxSlippagePercent !== null) throw new AppError(ErrorCodes.INVALID_REQUEST, 'maxSlippagePercent is not used by LIMIT orders: the limit price is the bound', 400);
    const price = input.limitPrice ?? null;
    if (price === null) throw new AppError(ErrorCodes.INVALID_PRICE, 'limitPrice is required for LIMIT orders', 400);
    const symbol = pair.config.symbol;
    const baseAsset = pair.config.baseAsset;
    const expiresAt = input.expiresAt ?? null;
    // Without an expiry the fingerprint stays as before: replays of older requests still match.
    const fingerprint = `${symbol}|${input.side}|${input.quantity.toString()}|LIMIT|${price.toString()}${expiresAt === null ? '' : `|exp:${expiresAt}`}`;

    return db.transaction(() => {
      const known = db.get<{ fingerprint: string; payload: string }>('SELECT fingerprint, payload FROM demo_orders WHERE user_id = ? AND client_order_id = ?', userId, input.clientOrderId);
      if (known !== undefined) {
        if (known.fingerprint !== fingerprint) {
          throw new AppError(ErrorCodes.IDEMPOTENCY_CONFLICT, 'clientOrderId was already used with different parameters', 409, { clientOrderId: input.clientOrderId });
        }
        return { order: normalizeOrder(JSON.parse(known.payload) as DemoOrder), replayed: true, balances: this.balanceViews(userId) };
      }

      this.validateQuantity(input.quantity, pair.rules);
      if (!price.isPositive()) throw new AppError(ErrorCodes.INVALID_PRICE, 'limitPrice must be positive', 400);
      if (!price.isMultipleOf(pair.rules.tickSize)) {
        throw new AppError(ErrorCodes.INVALID_PRICE, `limitPrice must be a multiple of ${pair.rules.tickSize.toString()}`, 400, { tickSize: pair.rules.tickSize.toString() });
      }
      const context = pair.getExecutionContext();
      if (!context.ok) {
        throw new AppError(ErrorCodes.MARKET_DATA_UNAVAILABLE, 'Market data is not available right now; order not accepted', 503, { reason: context.reason, symbol });
      }
      const reference = input.side === 'BUY' ? context.quote.ask : context.quote.bid;
      const band = config.limitPriceBandPercent.percentOf(reference);
      if (price.gt(reference.add(band)) || price.lt(reference.sub(band))) {
        throw new AppError(ErrorCodes.INVALID_PRICE, `limitPrice must be within ${config.limitPriceBandPercent.toString()}% of the current price`, 400, {
          min: reference.sub(band).toString(),
          max: reference.add(band).toString(),
        });
      }
      if (expiresAt !== null) {
        const nowMs = clock.now();
        if (expiresAt < nowMs + MIN_EXPIRY_MS || expiresAt > nowMs + MAX_EXPIRY_MS) {
          throw new AppError(ErrorCodes.INVALID_REQUEST, 'expiresAt must be from 1 minute to 90 days from now', 400, { min: nowMs + MIN_EXPIRY_MS, max: nowMs + MAX_EXPIRY_MS });
        }
      }
      const openCount = db.get<{ n: number }>('SELECT COUNT(*) AS n FROM demo_orders WHERE user_id = ? AND is_open = 1', userId)?.n ?? 0;
      if (Number(openCount) >= config.maxOpenOrders) {
        throw new AppError(ErrorCodes.LIMIT_REACHED, `At most ${config.maxOpenOrders} open orders; cancel one first`, 409, { maxOpenOrders: config.maxOpenOrders });
      }

      const precision = config.quotePrecision;
      const buy = input.side === 'BUY';
      const notionalAtLimit = input.quantity.mul(price).roundToScale(precision, 'ceil');
      const reserve = buy ? notionalAtLimit.add(notionalAtLimit.percentOf(config.feePercent).roundToScale(precision, 'ceil')) : input.quantity;
      const lockedAsset = buy ? quoteAsset : baseAsset;
      const free = this.balances(userId).get(lockedAsset) ?? Decimal.ZERO;
      let reject: RejectReason | null = null;
      if (notionalAtLimit.lt(config.minNotional)) reject = 'BELOW_MIN_NOTIONAL';
      else if (notionalAtLimit.gt(config.maxNotional)) reject = 'ABOVE_MAX_NOTIONAL';
      else if (free.lt(reserve)) reject = 'INSUFFICIENT_FUNDS';

      const now = clock.now();
      const orderId = `demo_ord_${this.newId()}`;
      const order: DemoOrder = {
        orderId,
        clientOrderId: input.clientOrderId,
        mode: 'DEMO',
        symbol,
        baseAsset,
        quoteAsset,
        side: input.side,
        type: 'LIMIT',
        limitPrice: price.toString(),
        stopPrice: null,
        trigger: null,
        triggered: true,
        triggeredAt: null,
        ocoGroupId: null,
        expiresAt,
        open: reject === null,
        lockedAmount: reject === null ? reserve.toString() : '0',
        lockedAsset,
        updatedAt: now,
        status: reject === null ? 'NEW' : 'REJECTED',
        rejectReason: reject,
        requestedQuantity: input.quantity.toString(),
        filledQuantity: '0',
        remainingQuantity: input.quantity.toString(),
        averagePrice: null,
        notional: '0',
        fee: '0',
        feeAsset: quoteAsset,
        spreadCost: '0',
        marketNotional: '0',
        baseDelta: '0',
        quoteDelta: '0',
        maxSlippagePercent: '0',
        executedQuote: { bid: context.quote.bid.toString(), ask: context.quote.ask.toString(), rawBid: context.quote.rawBid.toString(), rawAsk: context.quote.rawAsk.toString(), updateId: context.quote.updateId },
        note: reject === null ? null : 'DEMO order rejected; no balances were changed.',
        fills: [],
        createdAt: now,
      };
      if (reject === null) {
        this.setBalance(userId, lockedAsset, free.sub(reserve));
        this.setLocked(userId, lockedAsset, this.lockedOf(userId, lockedAsset).add(reserve));
        this.ledgerEntry(userId, 'ORDER_LOCK', lockedAsset, reserve.neg(), free.sub(reserve), orderId, now);
      }
      db.run(
        `INSERT INTO demo_orders (order_id, user_id, client_order_id, fingerprint, symbol, side, status, payload, created_at, order_type, is_open, locked)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'LIMIT', ?, ?)`,
        orderId,
        userId,
        input.clientOrderId,
        fingerprint,
        symbol,
        input.side,
        order.status,
        JSON.stringify(order),
        now,
        order.open ? 1 : 0,
        order.lockedAmount,
      );
      this.indexWake(order);
      // The marketable part fills right away, like on an exchange.
      const final = order.open ? (this.fillOpenOrder(userId, order, pair, context, now) ?? order) : order;
      return { order: final, replayed: false, balances: this.balanceViews(userId) };
    });
  }

  /** Cancels an open limit order and returns its reservation. Cancelling twice returns the same order. */
  cancelOrder(userId: string, orderId: string): { order: DemoOrder; balances: DemoBalance[] } {
    const { db, clock } = this.options;
    return db.transaction(() => {
      const row = db.get<{ payload: string; is_open: number }>('SELECT payload, is_open FROM demo_orders WHERE user_id = ? AND order_id = ?', userId, orderId);
      if (row === undefined) throw new AppError(ErrorCodes.NOT_FOUND, 'Order not found', 404);
      const order = normalizeOrder(JSON.parse(row.payload) as DemoOrder);
      if (Number(row.is_open) !== 1) {
        if (order.status === 'CANCELLED') return { order, balances: this.balanceViews(userId) };
        throw new AppError(ErrorCodes.ORDER_NOT_OPEN, `Order is ${order.status.toLowerCase()} and can not be cancelled`, 409, { status: order.status });
      }
      const now = clock.now();
      this.releaseLock(userId, order, now);
      const cancelled: DemoOrder = {
        ...order,
        status: 'CANCELLED',
        open: false,
        lockedAmount: '0',
        updatedAt: now,
        note: Decimal.parse(order.filledQuantity).isPositive() ? 'DEMO limit order cancelled after a partial fill; the reserved rest was returned.' : 'DEMO limit order cancelled; the reserved funds were returned.',
      };
      this.saveOrder(userId, cancelled);
      // OCO: cancelling one leg cancels the other (its reservation, if it holds it, comes back too).
      if (order.ocoGroupId) this.cancelSiblings(userId, order, now, 'DEMO OCO: the other leg was cancelled, so this one was cancelled too.');
      return { order: cancelled, balances: this.balanceViews(userId) };
    });
  }

  /**
   * Final release: closes every open LIMIT order whose expiresAt has passed, as EXPIRED, and returns
   * the reserved rest (what was filled stays filled). Each order is its own transaction that re-reads
   * the row, like a cancel. Returns the number of orders that expired.
   */
  expireOrders(now: number = this.options.clock.now()): number {
    const { db } = this.options;
    const due = db.all<{ user_id: string; order_id: string }>('SELECT user_id, order_id FROM demo_orders INDEXED BY demo_orders_expire WHERE is_open = 1 AND expire_at IS NOT NULL AND expire_at <= ? ORDER BY expire_at ASC LIMIT 500', now);
    let expired = 0;
    for (const { user_id: userId, order_id: orderId } of due) {
      const done = db.transaction(() => {
        const row = db.get<{ payload: string; is_open: number }>('SELECT payload, is_open FROM demo_orders WHERE user_id = ? AND order_id = ?', userId, orderId);
        if (row === undefined || Number(row.is_open) !== 1) return false;
        const order = normalizeOrder(JSON.parse(row.payload) as DemoOrder);
        if (typeof order.expiresAt !== 'number' || order.expiresAt > now) return false;
        this.releaseLock(userId, order, now);
        const partial = Decimal.parse(order.filledQuantity).isPositive();
        this.saveOrder(userId, {
          ...order,
          status: 'EXPIRED',
          open: false,
          lockedAmount: '0',
          updatedAt: now,
          note: partial ? 'DEMO limit order expired after a partial fill; the reserved rest was returned.' : 'DEMO limit order expired; the reserved funds were returned.',
        });
        return true;
      });
      if (done) expired += 1;
    }
    return expired;
  }

  /** Open limit orders of one account, oldest first. */
  openOrders(userId: string, symbol: string | null): DemoOrder[] {
    const rows = this.options.db.all<{ payload: string }>(
      // INDEXED BY: without it SQLite may walk the open orders of every user of the pair (demo_orders_open).
      `SELECT payload FROM demo_orders INDEXED BY demo_orders_user_open WHERE user_id = ? AND is_open = 1 ${symbol === null ? '' : 'AND symbol = ?'} ORDER BY seq ASC`,
      ...(symbol === null ? [userId] : [userId, symbol]),
    );
    return rows.map((r) => normalizeOrder(JSON.parse(r.payload) as DemoOrder));
  }

  /**
   * Checks every open limit order against the live book (oldest first) and fills what the price
   * allows. Pairs without live data are skipped: their orders simply wait. Each order is a separate
   * transaction that re-reads the row, so a concurrent cancel can never be filled afterwards.
   * Returns the number of orders that received a fill.
   */
  matchOpenOrders(): number {
    const { db, pairs, clock, logger } = this.options;
    // Expired orders leave the book before matching: an order is never filled after its time.
    this.expireOrders(clock.now());
    // The configured pairs (an order of a pair that is no longer configured can not be priced anyway).
    const symbols = pairs.symbols();
    let touched = 0;
    for (const symbol of symbols) {
      const pair = pairs.get(symbol);
      if (pair === undefined) continue;
      const context = pair.getExecutionContext();
      if (!context.ok) continue;
      // Phase 12: only the orders whose wake level the price has reached (index demo_orders_wake), in
      // the order they were placed. The margin covers the double rounding of the pre-filter; the exact
      // decision is made below on decimals, as before.
      const bid = Number(context.quote.bid.toString());
      const ask = Number(context.quote.ask.toString());
      const candidates = db.all<{ order_id: string; user_id: string; payload: string }>(
        WAKE_QUERY,
        symbol, 'BUY', 'DOWN', ask * (1 - WAKE_MARGIN),
        symbol, 'BUY', 'UP', ask * (1 + WAKE_MARGIN),
        symbol, 'SELL', 'UP', bid * (1 + WAKE_MARGIN),
        symbol, 'SELL', 'DOWN', bid * (1 - WAKE_MARGIN),
      );
      for (const candidate of candidates) {
        const order = normalizeOrder(JSON.parse(candidate.payload) as DemoOrder);
        const watched = watchedPrice(order.side, context.quote);
        // Phase 11: a conditional order first waits for its stop; only then its limit matters.
        const fires = waitingForTrigger(order) && triggerHit(order.trigger ?? 'UP', Decimal.parse(order.stopPrice ?? '0'), watched);
        if (waitingForTrigger(order) && !fires) continue;
        const limit = Decimal.parse(order.limitPrice ?? '0');
        const marketable = order.side === 'BUY' ? context.quote.ask.lte(limit) : context.quote.bid.gte(limit);
        if (!marketable && !fires) continue;
        try {
          const filled = db.transaction(() => {
            const fresh = db.get<{ payload: string; is_open: number }>('SELECT payload, is_open FROM demo_orders WHERE order_id = ?', candidate.order_id);
            if (fresh === undefined || Number(fresh.is_open) !== 1) return null;
            let current = normalizeOrder(JSON.parse(fresh.payload) as DemoOrder);
            if (waitingForTrigger(current)) {
              current = this.triggerOrder(candidate.user_id, current, watched, clock.now());
              this.events.onOrderTriggered?.(candidate.user_id, current);
            }
            return this.fillOpenOrder(candidate.user_id, current, pair, context, clock.now()) ?? (fires ? current : null);
          });
          if (filled !== null) touched += 1;
        } catch (error) {
          logger.error('Limit order fill failed; the order stays open', { orderId: candidate.order_id, error: error instanceof Error ? error.message : 'unknown' });
        }
      }
    }
    return touched;
  }

  /** Must run inside a transaction. Returns the updated order, or null when nothing could be filled. */
  private fillOpenOrder(userId: string, order: DemoOrder, pair: PairExecution, context: Extract<ReturnType<PairExecution['getExecutionContext']>, { ok: true }>, now: number): DemoOrder | null {
    const { config, logger } = this.options;
    const precision = config.quotePrecision;
    const buy = order.side === 'BUY';
    const requested = Decimal.parse(order.requestedQuantity);
    const filledBefore = Decimal.parse(order.filledQuantity);
    const remaining = requested.sub(filledBefore);
    if (!remaining.isPositive()) return null;
    const plan = planExecution({
      side: order.side,
      quantity: remaining,
      rawLevels: buy ? context.rawAsks : context.rawBids,
      slippagePercent: Decimal.ONE,
      spread: pair.spread,
      qtyStep: pair.rules.qtyStep,
      precision,
      limitPrice: Decimal.parse(order.limitPrice ?? '0'),
    });
    if (plan.filledQuantity.isZero()) return null;
    const fee = plan.notional.percentOf(config.feePercent).roundToScale(precision, 'ceil');
    const baseAsset = order.baseAsset;
    const quoteAsset = order.quoteAsset;
    let locked = Decimal.parse(order.lockedAmount);
    // What this fill takes out of the reservation (quote with fee for BUY, base for SELL).
    const spend = buy ? plan.notional.add(fee) : plan.filledQuantity;
    let fromLock = spend;
    if (spend.gt(locked)) {
      // Only rounding can get here (a fill price is never worse than the limit); cover it from free funds.
      const shortfall = spend.sub(locked);
      const free = this.balances(userId).get(order.lockedAsset) ?? Decimal.ZERO;
      if (free.lt(shortfall)) {
        logger.warn('Limit fill skipped: reservation and free funds do not cover it', { orderId: order.orderId });
        return null;
      }
      fromLock = locked;
    }
    locked = locked.sub(fromLock);

    // Balances and ledger. The ledger tracks FREE balances: the reserved amount first comes back
    // (ORDER_UNLOCK), then the trade and the fee are written as for a market order.
    this.setLocked(userId, order.lockedAsset, this.lockedOf(userId, order.lockedAsset).sub(fromLock));
    this.ledgerEntry(userId, 'ORDER_UNLOCK', order.lockedAsset, fromLock, (this.balances(userId).get(order.lockedAsset) ?? Decimal.ZERO).add(fromLock), order.orderId, now);
    const balances = this.balances(userId);
    let base = balances.get(baseAsset) ?? Decimal.ZERO;
    let quote = balances.get(quoteAsset) ?? Decimal.ZERO;
    if (buy) quote = quote.add(fromLock);
    else base = base.add(fromLock);
    // A SELL shortfall (rounding only) comes from free base, already part of `base`.
    const baseDelta = buy ? plan.filledQuantity : plan.filledQuantity.neg();
    const tradeQuote = buy ? plan.notional.neg() : plan.notional;
    base = base.add(baseDelta);
    const quoteAfterTrade = quote.add(tradeQuote);
    quote = quoteAfterTrade.sub(fee);
    if (base.isNegative() || quote.isNegative()) {
      logger.error('Balance invariant violated; limit fill aborted', { orderId: order.orderId });
      throw new AppError(ErrorCodes.INTERNAL_ERROR, 'Internal error', 500);
    }
    this.setBalance(userId, baseAsset, base);
    this.setBalance(userId, quoteAsset, quote);
    this.ledgerEntry(userId, 'TRADE', baseAsset, baseDelta, base, order.orderId, now);
    this.ledgerEntry(userId, 'TRADE', quoteAsset, tradeQuote, quoteAfterTrade, order.orderId, now);
    if (fee.isPositive()) this.ledgerEntry(userId, 'FEE', quoteAsset, fee.neg(), quote, order.orderId, now);
    this.options.accounting?.spread(quoteAsset, plan.spreadCost, order.orderId, now);
    const position = applyFillToPosition(this.position(userId, baseAsset), { side: order.side, quantity: plan.filledQuantity, notional: plan.notional, fee }, precision);
    this.writePosition(userId, baseAsset, position, now);

    const trades: DemoTrade[] = plan.fills.map((fill) => ({
      tradeId: `demo_trd_${this.newId()}`,
      orderId: order.orderId,
      mode: 'DEMO' as const,
      symbol: order.symbol,
      side: order.side,
      quantity: fill.quantity.toString(),
      price: fill.price.toString(),
      marketPrice: fill.rawPrice.toString(),
      notional: fill.notional.toString(),
      spreadCost: fill.spreadCost.toString(),
      createdAt: now,
    }));
    for (const trade of trades) {
      this.options.db.run('INSERT INTO demo_trades (trade_id, order_id, user_id, symbol, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)', trade.tradeId, order.orderId, userId, order.symbol, JSON.stringify(trade), now);
    }
    const filled = filledBefore.add(plan.filledQuantity);
    const notional = Decimal.parse(order.notional).add(plan.notional);
    const totalFee = Decimal.parse(order.fee).add(fee);
    const done = filled.eq(requested);
    let next: DemoOrder = {
      ...order,
      status: done ? 'FILLED' : 'PARTIALLY_FILLED',
      open: !done,
      lockedAmount: locked.toString(),
      updatedAt: now,
      filledQuantity: filled.toString(),
      remainingQuantity: requested.sub(filled).toString(),
      averagePrice: notional.div(filled, precision, 'half-up').toString(),
      notional: notional.toString(),
      fee: totalFee.toString(),
      spreadCost: Decimal.parse(order.spreadCost).add(plan.spreadCost).toString(),
      marketNotional: Decimal.parse(order.marketNotional).add(plan.marketNotional).toString(),
      baseDelta: Decimal.parse(order.baseDelta).add(baseDelta).toString(),
      quoteDelta: Decimal.parse(order.quoteDelta).add(buy ? plan.notional.add(fee).neg() : plan.notional.sub(fee)).toString(),
      executedQuote: { bid: context.quote.bid.toString(), ask: context.quote.ask.toString(), rawBid: context.quote.rawBid.toString(), rawAsk: context.quote.rawAsk.toString(), updateId: context.quote.updateId },
      fills: [...order.fills, ...trades],
      note: done ? null : 'DEMO limit order partially filled; the rest waits for its price.',
    };
    if (done && locked.isPositive()) {
      // Filled below the limit: the unused reservation goes back.
      this.releaseLock(userId, next, now);
      next = { ...next, lockedAmount: '0' };
    }
    this.saveOrder(userId, next);
    // OCO: the first fill of one leg cancels the other leg.
    if (next.ocoGroupId) this.cancelSiblings(userId, next, now, 'DEMO OCO: the other leg was executed, so this one was cancelled.');
    this.events.onOrderExecuted?.(userId, next);
    return next;
  }

  /** Open orders of the same OCO group except `order` (inside a transaction). */
  private siblings(userId: string, order: DemoOrder): DemoOrder[] {
    if (!order.ocoGroupId) return [];
    return this.options.db
      .all<{ payload: string }>('SELECT payload FROM demo_orders WHERE user_id = ? AND is_open = 1 AND order_id <> ?', userId, order.orderId)
      .map((r) => normalizeOrder(JSON.parse(r.payload) as DemoOrder))
      .filter((o) => o.ocoGroupId === order.ocoGroupId);
  }

  /** Cancels the other open legs of an OCO and returns what they reserve (inside a transaction). */
  private cancelSiblings(userId: string, order: DemoOrder, now: number, note: string): void {
    for (const other of this.siblings(userId, order)) {
      this.releaseLock(userId, other, now);
      this.saveOrder(userId, { ...other, status: 'CANCELLED', open: false, lockedAmount: '0', updatedAt: now, note });
    }
  }

  /**
   * A conditional order reached its stop (inside a transaction): it becomes executable at its limit. An
   * OCO stop leg takes over the reservation of the limit leg, which is cancelled.
   */
  private triggerOrder(userId: string, order: DemoOrder, price: Decimal, now: number): DemoOrder {
    let locked = Decimal.parse(order.lockedAmount);
    for (const other of this.siblings(userId, order)) {
      // The reservation moves; the reserved total of the account does not change, so no ledger entry.
      locked = locked.add(Decimal.parse(other.lockedAmount));
      this.saveOrder(userId, { ...other, status: 'CANCELLED', open: false, lockedAmount: '0', updatedAt: now, note: 'DEMO OCO: the stop leg triggered, so this leg was cancelled.' });
    }
    const next: DemoOrder = {
      ...order,
      triggered: true,
      triggeredAt: now,
      lockedAmount: locked.toString(),
      updatedAt: now,
      note: `DEMO ${TYPE_LABEL[order.type]} заявка сработала: цена ${price.toString()} достигла ${order.stopPrice ?? ''}.`,
    };
    this.saveOrder(userId, next);
    return next;
  }

  /** Returns what `order` still reserves to the free balance (inside a transaction). */
  private releaseLock(userId: string, order: DemoOrder, now: number): void {
    const amount = Decimal.parse(order.lockedAmount);
    if (!amount.isPositive()) return;
    const free = (this.balances(userId).get(order.lockedAsset) ?? Decimal.ZERO).add(amount);
    this.setBalance(userId, order.lockedAsset, free);
    this.setLocked(userId, order.lockedAsset, this.lockedOf(userId, order.lockedAsset).sub(amount));
    this.ledgerEntry(userId, 'ORDER_UNLOCK', order.lockedAsset, amount, free, order.orderId, now);
  }

  private saveOrder(userId: string, order: DemoOrder): void {
    const wake = wakeOf(order);
    this.options.db.run(
      'UPDATE demo_orders SET status = ?, payload = ?, is_open = ?, locked = ?, wake_dir = ?, wake_price = ?, expire_at = ? WHERE user_id = ? AND order_id = ?',
      order.status,
      JSON.stringify(order),
      order.open ? 1 : 0,
      order.lockedAmount,
      wake?.dir ?? null,
      wake?.price ?? null,
      order.open ? (order.expiresAt ?? null) : null,
      userId,
      order.orderId,
    );
  }

  /** Phase 12: the level that wakes a just-inserted open order (see wakeOf). */
  private indexWake(order: DemoOrder): void {
    if (order.open && typeof order.expiresAt === 'number') this.options.db.run('UPDATE demo_orders SET expire_at = ? WHERE order_id = ?', order.expiresAt, order.orderId);
    const wake = wakeOf(order);
    if (wake === null) return;
    this.options.db.run('UPDATE demo_orders SET wake_dir = ?, wake_price = ? WHERE order_id = ?', wake.dir, wake.price, order.orderId);
  }

  private writePosition(userId: string, asset: string, next: PositionState, now: number): void {
    this.options.db.run(
      `INSERT INTO demo_positions (user_id, asset, quantity, cost_basis, realized_pnl, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, asset) DO UPDATE SET quantity = excluded.quantity, cost_basis = excluded.cost_basis,
       realized_pnl = excluded.realized_pnl, updated_at = excluded.updated_at`,
      userId,
      asset,
      next.quantity.toString(),
      next.costBasis.toString(),
      next.realizedPnl.toString(),
      now,
    );
  }

  /** Reserved amount per asset (open limit orders). */
  lockedBalances(userId: string): Map<string, Decimal> {
    const rows = this.options.db.all<{ asset: string; locked: string }>('SELECT asset, locked FROM demo_balances WHERE user_id = ?', userId);
    return new Map(rows.map((r) => [r.asset, D(r.locked)]));
  }

  private lockedOf(userId: string, asset: string): Decimal {
    const row = this.options.db.get<{ locked: string }>('SELECT locked FROM demo_balances WHERE user_id = ? AND asset = ?', userId, asset);
    return row === undefined ? Decimal.ZERO : D(row.locked);
  }

  private setLocked(userId: string, asset: string, amount: Decimal): void {
    if (amount.isNegative()) {
      this.options.logger.error('Locked balance would go negative; aborted', { userId, asset });
      throw new AppError(ErrorCodes.INTERNAL_ERROR, 'Internal error', 500);
    }
    this.options.db.run(
      "INSERT INTO demo_balances (user_id, asset, amount, locked) VALUES (?, ?, '0', ?) ON CONFLICT(user_id, asset) DO UPDATE SET locked = excluded.locked",
      userId,
      asset,
      amount.toString(),
    );
  }

  private page<T>(
    table: 'demo_orders' | 'demo_trades' | 'demo_ledger',
    userId: string,
    query: { limit: number; before: number | null; symbol: string | null },
    map: (row: Record<string, unknown>) => T,
  ): Page<T> {
    const symbolFilter = query.symbol === null || table === 'demo_ledger' ? '' : 'AND symbol = ?';
    const params: Array<string | number> = [userId, query.before ?? Number.MAX_SAFE_INTEGER];
    if (symbolFilter !== '') params.push(query.symbol ?? '');
    params.push(query.limit + 1);
    const rows = this.options.db.all<Record<string, unknown>>(
      `SELECT * FROM ${table} WHERE user_id = ? AND seq < ? ${symbolFilter} ORDER BY seq DESC LIMIT ?`,
      ...params,
    );
    const pageRows = rows.slice(0, query.limit);
    const last = pageRows[pageRows.length - 1];
    return { items: pageRows.map(map), nextCursor: rows.length > query.limit && last !== undefined ? String(last.seq) : null };
  }

  private validateQuantity(quantity: Decimal, rules: PairRules): void {
    if (!quantity.isPositive()) throw new AppError(ErrorCodes.INVALID_QUANTITY, 'quantity must be positive', 400);
    if (!quantity.isMultipleOf(rules.qtyStep)) {
      throw new AppError(ErrorCodes.INVALID_QUANTITY, `quantity must be a multiple of ${rules.qtyStep.toString()}`, 400, { quantityStep: rules.qtyStep.toString() });
    }
    if (quantity.lt(rules.minQty)) {
      throw new AppError(ErrorCodes.INVALID_QUANTITY, `quantity must be at least ${rules.minQty.toString()}`, 400, { minQuantity: rules.minQty.toString() });
    }
  }

  private writeInitialBalance(userId: string, kind: DemoLedgerKind, now: number): void {
    const { config, quoteAsset } = this.options;
    this.setBalance(userId, quoteAsset, config.initialQuoteBalance);
    this.ledgerEntry(userId, kind, quoteAsset, config.initialQuoteBalance, config.initialQuoteBalance, null, now);
  }

  private setBalance(userId: string, asset: string, amount: Decimal): void {
    this.options.db.run(
      'INSERT INTO demo_balances (user_id, asset, amount) VALUES (?, ?, ?) ON CONFLICT(user_id, asset) DO UPDATE SET amount = excluded.amount',
      userId,
      asset,
      amount.toString(),
    );
  }

  private ledgerEntry(userId: string, kind: DemoLedgerKind, asset: string, amount: Decimal, balanceAfter: Decimal, orderId: string | null, now: number): void {
    // Phase 12: the equal and opposite posting on a system account, in the same transaction.
    this.options.accounting?.mirror(kind, asset, amount, orderId, now);
    this.options.db.run(
      'INSERT INTO demo_ledger (entry_id, user_id, kind, asset, amount, balance_after, order_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      `demo_led_${this.newId()}`,
      userId,
      kind,
      asset,
      amount.toString(),
      balanceAfter.toString(),
      orderId,
      now,
    );
  }

  private position(userId: string, asset: string): PositionState {
    const row = this.options.db.get<{ quantity: string; cost_basis: string; realized_pnl: string }>(
      'SELECT quantity, cost_basis, realized_pnl FROM demo_positions WHERE user_id = ? AND asset = ?',
      userId,
      asset,
    );
    return row === undefined
      ? { quantity: Decimal.ZERO, costBasis: Decimal.ZERO, realizedPnl: Decimal.ZERO }
      : { quantity: D(row.quantity), costBasis: D(row.cost_basis), realizedPnl: D(row.realized_pnl) };
  }

  private balanceViews(userId: string): DemoBalance[] {
    const { quoteAsset, pairs } = this.options;
    const balances = this.balances(userId);
    const order = [quoteAsset, ...pairs.symbols().map((s) => pairs.get(s)?.config.baseAsset ?? '')].filter((a) => a !== '');
    const extra = [...balances.keys()].filter((asset) => !order.includes(asset)).sort();
    const locked = this.lockedBalances(userId);
    return [...new Set([...order, ...extra])].map((asset) => ({ asset, free: (balances.get(asset) ?? Decimal.ZERO).toString(), locked: (locked.get(asset) ?? Decimal.ZERO).toString() }));
  }
}

/** Orders stored before Phase 5 lack the limit-order fields: fill them in, never change stored meaning. */
export function normalizeOrder(order: DemoOrder): DemoOrder {
  return {
    ...order,
    type: order.type ?? 'MARKET',
    limitPrice: order.limitPrice ?? null,
    open: order.open ?? false,
    lockedAmount: order.lockedAmount ?? '0',
    lockedAsset: order.lockedAsset ?? (order.side === 'BUY' ? order.quoteAsset : order.baseAsset),
    updatedAt: order.updatedAt ?? order.createdAt,
    stopPrice: order.stopPrice ?? null,
    trigger: order.trigger ?? null,
    triggered: order.triggered ?? true,
    triggeredAt: order.triggeredAt ?? null,
    ocoGroupId: order.ocoGroupId ?? null,
  };
}
