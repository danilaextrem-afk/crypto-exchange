/**
 * Futures simulator (DEMO, virtual funds). Not an exchange integration: no real order, key or
 * position exists anywhere. Prices come from the same live VeltriX quote as demo-trading; a stale or
 * missing quote rejects the action (the cache is never used as a live price).
 *
 * Every open / close / liquidation runs in ONE database transaction (BEGIN IMMEDIATE): the
 * idempotency check, the balance, the position, the user's ledger and the system side of the double
 * entry are committed together or not at all. The methods are synchronous, so two requests of this
 * process can never interleave inside one.
 */
import { randomUUID } from 'node:crypto';
import type { SystemLedger } from '../accounting/system-ledger.ts';
import type { Clock } from '../common/clock.ts';
import { Decimal } from '../common/decimal.ts';
import { AppError, ErrorCodes } from '../common/errors.ts';
import type { Logger } from '../common/logger.ts';
import type { DemoConfig } from '../config/config.ts';
import type {
  DemoLedgerKind,
  FuturesCloseResponse,
  FuturesLimits,
  FuturesOpenResponse,
  FuturesPosition,
  FuturesPreview,
  Page,
} from '../contracts/api-types.ts';
import type { Database } from '../db/database.ts';
import type { DemoLedger, PairDirectory, PairExecution } from '../demo-trading/demo-ledger.ts';
import type { InternalQuote } from '../spread-engine/spread-engine.ts';
import {
  MAINTENANCE_MARGIN_PERCENT,
  MAX_LEVERAGE,
  MIN_LEVERAGE,
  feeOf,
  isLiquidated,
  liquidationPrice,
  maintenanceMargin,
  marginRatioPercent,
  marginShare,
  pnlOf,
  riskLevel,
  settleClose,
  sizeFromMargin,
} from './futures-math.ts';
import type { FuturesSide } from './futures-math.ts';

export const MAX_OPEN_POSITIONS = 20;
const WAKE_MARGIN = 1e-9;
const D = (text: string): Decimal => Decimal.parse(text);

interface Row {
  seq: number;
  position_id: string;
  user_id: string;
  symbol: string;
  quote_asset: string;
  side: FuturesSide;
  leverage: number;
  status: 'OPEN' | 'CLOSED' | 'LIQUIDATED';
  quantity: string;
  initial_quantity: string;
  entry_price: string;
  margin: string;
  initial_margin: string;
  liq_price: string;
  realized_pnl: string;
  fees: string;
  close_price: string | null;
  close_reason: 'USER' | 'LIQUIDATION' | null;
  opened_at: number;
  closed_at: number | null;
}

export interface OpenInput {
  readonly clientRequestId: string;
  readonly symbol: string | null;
  readonly side: FuturesSide;
  readonly leverage: number;
  readonly margin: Decimal;
}

export interface CloseInput {
  readonly clientRequestId: string;
  readonly positionId: string;
  /** null = the whole position. */
  readonly quantity: Decimal | null;
}

interface Options {
  readonly db: Database;
  readonly config: DemoConfig;
  readonly quoteAsset: string;
  readonly pairs: PairDirectory;
  readonly ledger: Pick<DemoLedger, 'ensureAccount'>;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly accounting?: SystemLedger;
  readonly idFactory?: () => string;
  /** Liquidity guard: a reason string while the execution price deviates from the reference venues, else null. */
  readonly priceGuard?: (symbol: string) => string | null;
  /** Called after a position was liquidated (the transaction has committed); must not throw into the caller. */
  readonly onLiquidated?: (userId: string, position: FuturesPosition) => void;
}

/** Idempotency rows older than this are removed (a client retries within minutes, never after days). */
export const REQUEST_TTL_MS = 2 * 86_400_000;

type Live = { quote: InternalQuote };

export class FuturesService {
  private readonly o: Options;
  private readonly newId: () => string;

  constructor(options: Options) {
    this.o = options;
    this.newId = options.idFactory ?? (() => randomUUID());
  }

  limits(): FuturesLimits {
    const { config, quoteAsset } = this.o;
    return {
      minLeverage: MIN_LEVERAGE,
      maxLeverage: MAX_LEVERAGE,
      maintenanceMarginPercent: MAINTENANCE_MARGIN_PERCENT.toString(),
      feePercent: config.feePercent.toString(),
      minNotional: config.minNotional.toString(),
      maxNotional: config.maxNotional.toString(),
      maxOpenPositions: MAX_OPEN_POSITIONS,
      quoteAsset,
    };
  }

  // ------------------------------------------------------------------ reads

  /**
   * What the open positions are worth to the account's equity: the isolated margin they hold, plus the
   * unrealized PnL (floored at −margin per position) when EVERY position has a live price; otherwise
   * `unrealizedPnl` is null and `pricesLive` false (margin only, never presented as live).
   */
  valuation(userId: string): { margin: Decimal; unrealizedPnl: Decimal | null; pricesLive: boolean; open: number } {
    const rows = this.o.db.all<Row>("SELECT * FROM futures_positions WHERE user_id = ? AND status = 'OPEN'", userId);
    let margin = Decimal.ZERO;
    let pnl: Decimal | null = Decimal.ZERO;
    for (const row of rows) {
      const m = D(row.margin);
      margin = margin.add(m);
      const live = this.liveOrNull(row.symbol);
      if (live === null) {
        pnl = null;
        continue;
      }
      const mark = row.side === 'LONG' ? live.quote.bid : live.quote.ask;
      const raw = pnlOf(row.side, D(row.entry_price), mark, D(row.quantity), this.o.config.quotePrecision);
      if (pnl !== null) pnl = pnl.add(raw.lt(m.neg()) ? m.neg() : raw);
    }
    return { margin, unrealizedPnl: pnl, pricesLive: pnl !== null, open: rows.length };
  }

  /** Removes idempotency rows past their TTL; returns how many. */
  pruneRequests(now: number = this.o.clock.now()): number {
    return this.o.db.run('DELETE FROM futures_requests WHERE created_at < ?', now - REQUEST_TTL_MS).changes;
  }

  preview(userId: string, input: { symbol: string | null; side: FuturesSide; leverage: number; margin: Decimal }): FuturesPreview {
    this.o.ledger.ensureAccount(userId);
    const pair = this.pair(input.symbol);
    const live = this.live(pair);
    const plan = this.plan(pair, live, input.side, input.leverage, input.margin);
    const available = this.free(userId);
    const required = plan.initialMargin.add(plan.fee);
    return {
      symbol: pair.config.symbol,
      side: input.side,
      leverage: input.leverage,
      entryPrice: plan.entry.toString(),
      quantity: plan.quantity.toString(),
      notional: plan.notional.toString(),
      initialMargin: plan.initialMargin.toString(),
      maintenanceMargin: maintenanceMargin(plan.notional, this.o.config.quotePrecision).toString(),
      fee: plan.fee.toString(),
      liquidationPrice: plan.liq.toString(),
      required: required.toString(),
      available: available.toString(),
      enoughFunds: available.gte(required),
    };
  }

  /** Open positions, newest first, priced with the live quote (null mark price while the data is not live). */
  openPositions(userId: string): FuturesPosition[] {
    this.checkLiquidations();
    const rows = this.o.db.all<Row>("SELECT * FROM futures_positions WHERE user_id = ? AND status = 'OPEN' ORDER BY seq DESC", userId);
    return rows.map((r) => this.view(r));
  }

  history(userId: string, query: { limit: number; before: number | null }): Page<FuturesPosition> {
    const rows = this.o.db.all<Row>(
      "SELECT * FROM futures_positions WHERE user_id = ? AND status != 'OPEN' AND seq < ? ORDER BY seq DESC LIMIT ?",
      userId,
      query.before ?? Number.MAX_SAFE_INTEGER,
      query.limit + 1,
    );
    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    return { items: page.map((r) => this.view(r)), nextCursor: rows.length > query.limit && last !== undefined ? String(last.seq) : null };
  }

  get(userId: string, positionId: string): FuturesPosition | null {
    const row = this.o.db.get<Row>('SELECT * FROM futures_positions WHERE user_id = ? AND position_id = ?', userId, positionId);
    return row === undefined ? null : this.view(row);
  }

  // ------------------------------------------------------------------ open

  open(userId: string, input: OpenInput): FuturesOpenResponse {
    const { db, clock } = this.o;
    this.o.ledger.ensureAccount(userId);
    const pair = this.pair(input.symbol);
    const symbol = pair.config.symbol;
    const fingerprint = `open|${symbol}|${input.side}|${input.leverage}|${input.margin.toString()}`;
    return db.transaction(() => {
      const replay = this.replay<FuturesOpenResponse>(userId, input.clientRequestId, fingerprint);
      if (replay !== null) return { ...replay, replayed: true };

      const live = this.live(pair);
      const { quoteAsset } = this.o;
      const plan = this.plan(pair, live, input.side, input.leverage, input.margin);
      const free = this.free(userId);
      const required = plan.initialMargin.add(plan.fee);
      if (free.lt(required)) {
        throw new AppError(ErrorCodes.INSUFFICIENT_FUNDS, 'Недостаточно свободных виртуальных средств для маржи и комиссии', 409, { required: required.toString(), available: free.toString() });
      }
      const openCount = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM futures_positions WHERE user_id = ? AND status = 'OPEN'", userId)?.n ?? 0;
      if (openCount >= MAX_OPEN_POSITIONS) {
        throw new AppError(ErrorCodes.LIMIT_REACHED, `Не больше ${MAX_OPEN_POSITIONS} открытых позиций`, 409, { limit: MAX_OPEN_POSITIONS });
      }

      const now = clock.now();
      const positionId = `fut_pos_${this.newId()}`;
      db.run(
        `INSERT INTO futures_positions (position_id, user_id, symbol, quote_asset, side, leverage, status, quantity, initial_quantity, entry_price, margin, initial_margin,
           liq_price, liq_wake, realized_pnl, fees, opened_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'OPEN', ?, ?, ?, ?, ?, ?, ?, '0', ?, ?, ?)`,
        positionId, userId, symbol, quoteAsset, input.side, input.leverage,
        plan.quantity.toString(), plan.quantity.toString(), plan.entry.toString(), plan.initialMargin.toString(), plan.initialMargin.toString(),
        plan.liq.toString(), Number(plan.liq.toString()), plan.fee.toString(), now, now,
      );
      let balance = free;
      balance = this.post(userId, 'FUTURES_MARGIN', plan.initialMargin.neg(), balance, positionId, now);
      balance = this.post(userId, 'FEE', plan.fee.neg(), balance, positionId, now);
      const row = this.row(userId, positionId);
      const response: FuturesOpenResponse = { position: this.view(row, live), fee: plan.fee.toString(), available: balance.toString(), replayed: false };
      this.remember(userId, input.clientRequestId, fingerprint, response, now);
      return response;
    });
  }

  // ------------------------------------------------------------------ close

  close(userId: string, input: CloseInput): FuturesCloseResponse {
    const { db, clock } = this.o;
    this.o.ledger.ensureAccount(userId);
    const fingerprint = `close|${input.positionId}|${input.quantity === null ? 'ALL' : input.quantity.toString()}`;
    const result = db.transaction(() => {
      const replay = this.replay<FuturesCloseResponse>(userId, input.clientRequestId, fingerprint);
      if (replay !== null) return { ...replay, replayed: true };

      const found = db.get<Row>('SELECT * FROM futures_positions WHERE user_id = ? AND position_id = ?', userId, input.positionId);
      if (found === undefined) throw new AppError(ErrorCodes.NOT_FOUND, 'Позиция не найдена', 404);
      if (found.status !== 'OPEN') throw new AppError(ErrorCodes.INVALID_REQUEST, 'Позиция уже закрыта', 409);
      const pair = this.pair(found.symbol);
      const live = this.live(pair);
      const total = D(found.quantity);
      let part = input.quantity ?? total;
      if (!part.isPositive()) throw new AppError(ErrorCodes.INVALID_QUANTITY, 'Количество должно быть положительным', 400);
      if (part.gt(total)) throw new AppError(ErrorCodes.INVALID_QUANTITY, 'Количество больше размера позиции', 400, { quantity: total.toString() });
      if (!part.isMultipleOf(pair.rules.qtyStep)) throw new AppError(ErrorCodes.INVALID_QUANTITY, `Количество должно быть кратно ${pair.rules.qtyStep.toString()}`, 400, { quantityStep: pair.rules.qtyStep.toString() });
      const rest = total.sub(part);
      if (rest.isPositive() && (rest.lt(pair.rules.minQty) || part.lt(pair.rules.minQty))) {
        throw new AppError(ErrorCodes.INVALID_QUANTITY, `Часть и остаток должны быть не меньше ${pair.rules.minQty.toString()}; иначе закройте позицию целиком`, 400, { minQuantity: pair.rules.minQty.toString() });
      }
      const now = clock.now();
      const closePrice = found.side === 'LONG' ? live.quote.bid : live.quote.ask;
      // While the liquidity guard distrusts the price, a close is an ordinary (loss-capped) close, never a liquidation.
      const liquidated = this.o.priceGuard?.(found.symbol) == null && isLiquidated(found.side, closePrice, D(found.liq_price));
      if (liquidated) part = total; // a price beyond the liquidation price never gets a normal close
      const response = this.settle(found, part, closePrice, liquidated, now);
      this.remember(userId, input.clientRequestId, fingerprint, response, now);
      return response;
    });
    if (!result.replayed && result.liquidated) this.announce(userId, result.position);
    return result;
  }

  // ------------------------------------------------------------------ liquidation

  /**
   * Closes every open position whose liquidation price the live quote has reached (index
   * futures_positions_wake finds the candidates, the decision is exact decimal). Pairs without live
   * data are skipped. One transaction per position that re-reads the row. Returns how many were liquidated.
   */
  checkLiquidations(): number {
    const { db, pairs, clock, logger } = this.o;
    let count = 0;
    for (const symbol of pairs.symbols()) {
      const pair = pairs.get(symbol);
      if (pair === undefined) continue;
      const context = pair.getExecutionContext();
      if (!context.ok) continue;
      // The liquidity guard distrusts this price (it would refuse new opens): do not liquidate on it, look again next tick.
      if (this.o.priceGuard?.(symbol) != null) continue;
      const bid = Number(context.quote.bid.toString());
      const ask = Number(context.quote.ask.toString());
      const candidates = db.all<{ position_id: string; user_id: string }>(
        `SELECT position_id, user_id FROM futures_positions INDEXED BY futures_positions_wake WHERE status = 'OPEN' AND symbol = ? AND side = 'LONG' AND liq_wake >= ?
         UNION ALL
         SELECT position_id, user_id FROM futures_positions INDEXED BY futures_positions_wake WHERE status = 'OPEN' AND symbol = ? AND side = 'SHORT' AND liq_wake <= ?`,
        symbol, bid * (1 - WAKE_MARGIN), symbol, ask * (1 + WAKE_MARGIN),
      );
      for (const candidate of candidates) {
        try {
          let liquidatedView: FuturesPosition | null = null;
          const done = db.transaction(() => {
            const row = db.get<Row>('SELECT * FROM futures_positions WHERE position_id = ?', candidate.position_id);
            if (row === undefined || row.status !== 'OPEN') return false;
            const price = row.side === 'LONG' ? context.quote.bid : context.quote.ask;
            if (!isLiquidated(row.side, price, D(row.liq_price))) return false;
            liquidatedView = this.settle(row, D(row.quantity), price, true, clock.now()).position;
            return true;
          });
          if (done) {
            count += 1;
            if (liquidatedView !== null) this.announce(candidate.user_id, liquidatedView);
          }
        } catch (error) {
          logger.error('Futures liquidation failed; the position stays open', { positionId: candidate.position_id, error: error instanceof Error ? error.message : 'unknown' });
        }
      }
    }
    return count;
  }

  // ------------------------------------------------------------------ internals

  private announce(userId: string, position: FuturesPosition): void {
    try {
      this.o.onLiquidated?.(userId, position);
    } catch (error) {
      this.o.logger.warn('Futures liquidation notice failed', { error: error instanceof Error ? error.message : 'unknown' });
    }
  }

  /** Must run inside a transaction. Closes `part` of the position and books everything. */
  private settle(row: Row, part: Decimal, closePrice: Decimal, liquidated: boolean, now: number): FuturesCloseResponse {
    const { db, config } = this.o;
    const precision = config.quotePrecision;
    const total = D(row.quantity);
    const margin = D(row.margin);
    const entry = D(row.entry_price);
    const full = part.gte(total);
    const released = marginShare(margin, part, total, precision);
    const rawPnl = pnlOf(row.side, entry, closePrice, part, precision);
    const notionalAtClose = part.mul(closePrice).roundToScale(precision, 'half-up');
    const settlement = liquidated
      ? settleClose({ marginReturned: released, rawPnl: released.neg(), fee: Decimal.ZERO })
      : settleClose({ marginReturned: released, rawPnl, fee: feeOf(notionalAtClose, config.feePercent, precision) });

    let balance = this.free(row.user_id);
    balance = this.post(row.user_id, 'FUTURES_MARGIN', settlement.marginReturned, balance, row.position_id, now);
    balance = this.post(row.user_id, 'FUTURES_PNL', settlement.pnl, balance, row.position_id, now);
    balance = this.post(row.user_id, 'FEE', settlement.fee.neg(), balance, row.position_id, now);
    if (balance.isNegative()) {
      this.o.logger.error('Balance invariant violated; futures close aborted', { userId: row.user_id });
      throw new AppError(ErrorCodes.INTERNAL_ERROR, 'Internal error', 500);
    }

    const remaining = total.sub(part);
    const status = full ? (liquidated ? 'LIQUIDATED' : 'CLOSED') : 'OPEN';
    db.run(
      `UPDATE futures_positions SET quantity = ?, margin = ?, realized_pnl = ?, fees = ?, status = ?, close_price = ?, close_reason = ?, closed_at = ?, updated_at = ? WHERE position_id = ?`,
      remaining.toString(),
      margin.sub(settlement.marginReturned).toString(),
      D(row.realized_pnl).add(settlement.pnl).toString(),
      D(row.fees).add(settlement.fee).toString(),
      status,
      closePrice.toString(),
      full ? (liquidated ? 'LIQUIDATION' : 'USER') : null,
      full ? now : null,
      now,
      row.position_id,
    );
    const updated = this.row(row.user_id, row.position_id);
    return {
      position: this.view(updated),
      closedQuantity: part.toString(),
      closePrice: closePrice.toString(),
      pnl: settlement.pnl.toString(),
      fee: settlement.fee.toString(),
      net: settlement.net.toString(),
      liquidated,
      available: balance.toString(),
      replayed: false,
    };
  }

  private plan(pair: PairExecution, live: Live, side: FuturesSide, leverage: number, margin: Decimal) {
    const { config } = this.o;
    if (!Number.isInteger(leverage) || leverage < MIN_LEVERAGE || leverage > MAX_LEVERAGE) {
      throw new AppError(ErrorCodes.INVALID_REQUEST, `Плечо — целое число от ${MIN_LEVERAGE} до ${MAX_LEVERAGE}`, 400);
    }
    if (!margin.isPositive()) throw new AppError(ErrorCodes.INVALID_REQUEST, 'Сумма маржи должна быть положительной', 400);
    const precision = config.quotePrecision;
    const entry = side === 'LONG' ? live.quote.ask : live.quote.bid;
    const sizing = sizeFromMargin({ margin, leverage, entryPrice: entry, qtyStep: pair.rules.qtyStep, precision });
    if (sizing.quantity.lt(pair.rules.minQty)) throw new AppError(ErrorCodes.INVALID_QUANTITY, `Размер позиции меньше минимального (${pair.rules.minQty.toString()}); увеличьте сумму или плечо`, 400, { minQuantity: pair.rules.minQty.toString() });
    if (sizing.notional.lt(config.minNotional)) throw new AppError(ErrorCodes.INVALID_REQUEST, `Объём позиции меньше минимального (${config.minNotional.toString()})`, 400, { minNotional: config.minNotional.toString() });
    if (sizing.notional.gt(config.maxNotional)) throw new AppError(ErrorCodes.INVALID_REQUEST, `Объём позиции больше максимального (${config.maxNotional.toString()})`, 400, { maxNotional: config.maxNotional.toString() });
    const fee = feeOf(sizing.notional, config.feePercent, precision);
    const liq = liquidationPrice(side, entry, leverage, pair.rules.tickSize);
    return { ...sizing, entry, fee, liq };
  }

  private pair(symbol: string | null): PairExecution {
    const { pairs } = this.o;
    const pair = symbol === null ? pairs.defaultPair : pairs.get(symbol);
    if (pair === undefined) throw new AppError(ErrorCodes.UNKNOWN_SYMBOL, `Unknown symbol. Available: ${pairs.symbols().join(', ')}`, 400, { symbols: pairs.symbols() });
    return pair;
  }

  /** The live quote or a refusal: a stale / missing quote is never replaced by a cached price. */
  private live(pair: PairExecution): Live {
    const context = pair.getExecutionContext();
    if (!context.ok) throw new AppError(ErrorCodes.MARKET_DATA_UNAVAILABLE, 'Рыночные данные сейчас недоступны; действие не выполнено', 503, { reason: context.reason, symbol: pair.config.symbol });
    return { quote: context.quote };
  }

  private liveOrNull(symbol: string): Live | null {
    const pair = this.o.pairs.get(symbol);
    if (pair === undefined) return null;
    const context = pair.getExecutionContext();
    return context.ok ? { quote: context.quote } : null;
  }

  private free(userId: string): Decimal {
    const row = this.o.db.get<{ amount: string }>('SELECT amount FROM demo_balances WHERE user_id = ? AND asset = ?', userId, this.o.quoteAsset);
    return row === undefined ? Decimal.ZERO : D(row.amount);
  }

  /** One user posting plus its system mirror; returns the new free balance. Inside a transaction. */
  private post(userId: string, kind: DemoLedgerKind, amount: Decimal, balance: Decimal, positionId: string, now: number): Decimal {
    if (amount.isZero()) return balance;
    const { db, quoteAsset, accounting } = this.o;
    const next = balance.add(amount);
    if (next.isNegative()) throw new AppError(ErrorCodes.INSUFFICIENT_FUNDS, 'Недостаточно свободных виртуальных средств', 409);
    db.run('INSERT INTO demo_balances (user_id, asset, amount) VALUES (?, ?, ?) ON CONFLICT(user_id, asset) DO UPDATE SET amount = excluded.amount', userId, quoteAsset, next.toString());
    accounting?.mirror(kind, quoteAsset, amount, positionId, now);
    db.run(
      'INSERT INTO demo_ledger (entry_id, user_id, kind, asset, amount, balance_after, order_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      `demo_led_${this.newId()}`, userId, kind, quoteAsset, amount.toString(), next.toString(), positionId, now,
    );
    return next;
  }

  private replay<T>(userId: string, key: string, fingerprint: string): T | null {
    const known = this.o.db.get<{ fingerprint: string; response: string }>('SELECT fingerprint, response FROM futures_requests WHERE user_id = ? AND client_request_id = ?', userId, key);
    if (known === undefined) return null;
    if (known.fingerprint !== fingerprint) throw new AppError(ErrorCodes.IDEMPOTENCY_CONFLICT, 'clientRequestId уже использован с другими параметрами', 409, { clientRequestId: key });
    return JSON.parse(known.response) as T;
  }

  private remember(userId: string, key: string, fingerprint: string, response: unknown, now: number): void {
    this.o.db.run('INSERT INTO futures_requests (user_id, client_request_id, fingerprint, response, created_at) VALUES (?, ?, ?, ?, ?)', userId, key, fingerprint, JSON.stringify(response), now);
  }

  private row(userId: string, positionId: string): Row {
    const row = this.o.db.get<Row>('SELECT * FROM futures_positions WHERE user_id = ? AND position_id = ?', userId, positionId);
    if (row === undefined) throw new AppError(ErrorCodes.INTERNAL_ERROR, 'Internal error', 500);
    return row;
  }

  private view(row: Row, liveOverride?: Live | null): FuturesPosition {
    const precision = this.o.config.quotePrecision;
    const entry = D(row.entry_price);
    const quantity = D(row.quantity);
    const margin = D(row.margin);
    const open = row.status === 'OPEN';
    const live = open ? (liveOverride ?? this.liveOrNull(row.symbol)) : null;
    const mark = live === null ? null : row.side === 'LONG' ? live.quote.bid : live.quote.ask;
    const maintenance = maintenanceMargin(quantity.mul(entry).roundToScale(precision, 'half-up'), precision);
    const unrealized = mark === null ? null : pnlOf(row.side, entry, mark, quantity, precision);
    const ratio = unrealized === null ? null : marginRatioPercent(maintenance, margin, unrealized);
    return {
      positionId: row.position_id,
      mode: 'DEMO',
      symbol: row.symbol,
      side: row.side,
      leverage: Number(row.leverage),
      status: row.status,
      quantity: row.quantity,
      initialQuantity: row.initial_quantity,
      entryPrice: row.entry_price,
      notional: quantity.mul(entry).roundToScale(precision, 'half-up').toString(),
      margin: row.margin,
      initialMargin: row.initial_margin,
      maintenanceMargin: maintenance.toString(),
      liquidationPrice: row.liq_price,
      markPrice: mark === null ? null : mark.toString(),
      unrealizedPnl: unrealized === null ? null : unrealized.toString(),
      marginRatioPercent: ratio === null ? null : ratio.toString(),
      risk: ratio === null ? null : riskLevel(ratio),
      realizedPnl: row.realized_pnl,
      fees: row.fees,
      closePrice: row.close_price,
      closeReason: row.close_reason,
      openedAt: Number(row.opened_at),
      closedAt: row.closed_at === null ? null : Number(row.closed_at),
    };
  }
}
