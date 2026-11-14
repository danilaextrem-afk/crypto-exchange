/**
 * Pure simulations for the education scenarios. All numbers are invented sample values and are never
 * presented as market data. No React, no network: deterministic functions only.
 */

export type Side = 'BUY' | 'SELL';
export type StopKind = 'STOP_MARKET' | 'STOP_LIMIT' | 'TAKE_PROFIT';

export interface Level {
  price: number;
  qty: number;
}

/** asks ascending by price, bids descending by price. */
export interface SampleBook {
  asks: readonly Level[];
  bids: readonly Level[];
}

export interface Fill {
  price: number;
  qty: number;
}

export type SimStatus = 'NEW' | 'PARTIALLY_FILLED' | 'FILLED' | 'CANCELLED' | 'REJECTED';

export interface MatchResult {
  fills: Fill[];
  filledQty: number;
  /** Quantity left after matching. */
  remainingQty: number;
  /** Average price of the fills, null when nothing was filled. */
  avgPrice: number | null;
  /** True when the remainder stays in the book (LIMIT); false when it is cancelled (MARKET). */
  rests: boolean;
  status: SimStatus;
}

/** Removes binary floating-point noise (sums of tenths). */
export function round(n: number, digits = 8): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

/**
 * Matches an order against the opposite side of the book, best price first.
 * `limitPrice === null` is a MARKET order: the unfilled rest is cancelled (and nothing filled = REJECTED).
 * With a limit price the order never trades worse than the limit and the rest waits in the book.
 */
export function matchAgainstBook(book: SampleBook, side: Side, qty: number, limitPrice: number | null): MatchResult {
  const levels = side === 'BUY' ? book.asks : book.bids;
  const fills: Fill[] = [];
  let left = qty;
  for (const level of levels) {
    if (left <= 0) break;
    if (limitPrice !== null) {
      const acceptable = side === 'BUY' ? level.price <= limitPrice : level.price >= limitPrice;
      if (!acceptable) break;
    }
    const take = round(Math.min(left, level.qty));
    if (take <= 0) continue;
    fills.push({ price: level.price, qty: take });
    left = round(left - take);
  }
  const filledQty = round(fills.reduce((s, f) => s + f.qty, 0));
  const cost = fills.reduce((s, f) => s + f.price * f.qty, 0);
  const avgPrice = filledQty > 0 ? round(cost / filledQty, 6) : null;
  const rests = limitPrice !== null && left > 0;
  let status: SimStatus;
  if (left <= 0) status = 'FILLED';
  else if (filledQty > 0) status = 'PARTIALLY_FILLED';
  else status = limitPrice === null ? 'REJECTED' : 'NEW';
  return { fills, filledQty, remainingQty: left, avgPrice, rests, status };
}

/** Does the VeltriX price of the order's side reach the stop level? */
export function stopTriggers(kind: StopKind, side: Side, stopPrice: number, price: number): boolean {
  // STOP_*: SELL below the price, BUY above it. TAKE_PROFIT: the opposite direction.
  const downwards = kind === 'TAKE_PROFIT' ? side === 'BUY' : side === 'SELL';
  return downwards ? price <= stopPrice : price >= stopPrice;
}

export interface StopTick {
  price: number;
  triggered: boolean;
}

export interface StopRun {
  ticks: StopTick[];
  /** Index of the first tick that triggered the order, null if it never did. */
  triggerIndex: number | null;
}

/** Walks a price path; once triggered the order stays triggered. */
export function simulateStop(kind: StopKind, side: Side, stopPrice: number, path: readonly number[]): StopRun {
  let triggerIndex: number | null = null;
  const ticks = path.map((price, i) => {
    if (triggerIndex === null && stopTriggers(kind, side, stopPrice, price)) triggerIndex = i;
    return { price, triggered: triggerIndex !== null && i >= triggerIndex };
  });
  return { ticks, triggerIndex };
}

export type OcoLeg = 'LIMIT' | 'STOP';
export type OcoLegStatus = 'NEW' | 'FILLED' | 'TRIGGERED' | 'CANCELLED';

export interface OcoTick {
  price: number;
  limit: OcoLegStatus;
  stop: OcoLegStatus;
}

export interface OcoRun {
  ticks: OcoTick[];
  winner: OcoLeg | null;
  winnerIndex: number | null;
}

/** Does the limit leg fill at this price? SELL: price at or above the limit; BUY: at or below. */
export function limitLegFills(side: Side, limitPrice: number, price: number): boolean {
  return side === 'SELL' ? price >= limitPrice : price <= limitPrice;
}

/**
 * OCO: a LIMIT leg and a STOP_MARKET leg. The first leg that fills / triggers wins; the sibling is
 * CANCELLED at the same moment and nothing it does afterwards matters.
 */
export function simulateOco(side: Side, limitPrice: number, stopPrice: number, path: readonly number[]): OcoRun {
  let winner: OcoLeg | null = null;
  let winnerIndex: number | null = null;
  const ticks = path.map((price, i): OcoTick => {
    if (winner === null) {
      if (limitLegFills(side, limitPrice, price)) {
        winner = 'LIMIT';
        winnerIndex = i;
      } else if (stopTriggers('STOP_MARKET', side, stopPrice, price)) {
        winner = 'STOP';
        winnerIndex = i;
      }
    }
    if (winner === 'LIMIT') return { price, limit: 'FILLED', stop: 'CANCELLED' };
    if (winner === 'STOP') return { price, limit: 'CANCELLED', stop: 'TRIGGERED' };
    return { price, limit: 'NEW', stop: 'NEW' };
  });
  return { ticks, winner, winnerIndex };
}

export interface RestingOrder {
  qty: number;
  filledQty: number;
  status: SimStatus;
}

export function newRestingOrder(qty: number): RestingOrder {
  return { qty, filledQty: 0, status: 'NEW' };
}

/** A trade at the order's price consumes part of it. Closed orders do not change. */
export function applyTrade(order: RestingOrder, tradeQty: number): RestingOrder {
  if (order.status === 'FILLED' || order.status === 'CANCELLED' || order.status === 'REJECTED') return order;
  const filledQty = round(Math.min(order.qty, order.filledQty + Math.max(0, tradeQty)));
  const status: SimStatus = filledQty >= order.qty ? 'FILLED' : filledQty > 0 ? 'PARTIALLY_FILLED' : 'NEW';
  return { qty: order.qty, filledQty, status };
}

/** Cancels the unfilled rest. The filled part stays; returns the quantity whose reserve is released. */
export function cancelResting(order: RestingOrder): { order: RestingOrder; released: number } {
  if (order.status === 'FILLED' || order.status === 'CANCELLED' || order.status === 'REJECTED') return { order, released: 0 };
  return { order: { ...order, status: 'CANCELLED' }, released: round(order.qty - order.filledQty) };
}

// ---------------------------------------------------------------------------------------------
// Futures simulator (education): isolated margin, simplified formulas on invented numbers.
// ---------------------------------------------------------------------------------------------

export type PositionSide = 'LONG' | 'SHORT';
export type FuturesOutcome = 'LIQUIDATED' | 'STOPPED' | 'OPEN';

/** Simplified maintenance margin rate used only in the learning example. */
export const MAINTENANCE_RATE = 0.005;

export interface FuturesTick {
  price: number;
  /** Unrealised result in margin currency, never below -margin. */
  pnl: number;
  /** margin + pnl. */
  equity: number;
}

export interface FuturesRun {
  side: PositionSide;
  entry: number;
  leverage: number;
  margin: number;
  notional: number;
  liqPrice: number;
  stopPrice: number | null;
  ticks: FuturesTick[];
  outcome: FuturesOutcome;
  /** Index of the tick where the position closed, or null while it stays open. */
  exitIndex: number | null;
  exitPrice: number | null;
  /** Result at the end of the run (realised if closed). */
  pnl: number;
}

/** Position size in quote currency: margin × leverage. */
export function positionNotional(margin: number, leverage: number): number {
  return round(margin * leverage, 8);
}

/** Simplified isolated-margin liquidation price (before fees). Falls back to 0 for invalid input. */
export function liquidationPrice(side: PositionSide, entry: number, leverage: number): number {
  if (!(entry > 0) || !(leverage >= 1)) return 0;
  const raw = side === 'LONG' ? entry * (1 - 1 / leverage + MAINTENANCE_RATE) : entry * (1 + 1 / leverage - MAINTENANCE_RATE);
  return round(Math.max(raw, 0), 4);
}

/** Result of a position at `price` (not capped by margin). */
export function unrealisedPnl(side: PositionSide, entry: number, price: number, notional: number): number {
  if (!(entry > 0)) return 0;
  const move = side === 'LONG' ? (price - entry) / entry : (entry - price) / entry;
  return round(notional * move, 6);
}

/** Stop-loss price at `pct` percent against the position. */
export function stopLossPrice(side: PositionSide, entry: number, pct: number): number {
  return round(side === 'LONG' ? entry * (1 - pct / 100) : entry * (1 + pct / 100), 4);
}

/** True when `price` has reached the level from the "against the position" side. */
function reached(side: PositionSide, price: number, level: number): boolean {
  return side === 'LONG' ? price <= level : price >= level;
}

/**
 * Walks a price path. Liquidation or stop-loss is hit by whichever level is closer to the entry.
 * Closing happens exactly at the level (a real market may fill worse: gaps, thin book).
 */
export function simulateFutures(side: PositionSide, entry: number, leverage: number, margin: number, stopPct: number | null, path: readonly number[]): FuturesRun {
  const notional = positionNotional(margin, leverage);
  const liq = liquidationPrice(side, entry, leverage);
  const stop = stopPct === null ? null : stopLossPrice(side, entry, stopPct);
  const stopFirst = stop !== null && (side === 'LONG' ? stop > liq : stop < liq);
  const ticks: FuturesTick[] = [];
  let outcome: FuturesOutcome = 'OPEN';
  let exitIndex: number | null = null;
  let exitPrice: number | null = null;
  let pnl = 0;
  for (let i = 0; i < path.length; i++) {
    const price = path[i]!;
    const hitLiq = reached(side, price, liq);
    const hitStop = stop !== null && reached(side, price, stop);
    if (hitStop && (stopFirst || !hitLiq)) {
      outcome = 'STOPPED';
      exitPrice = stop;
      pnl = unrealisedPnl(side, entry, stop!, notional);
    } else if (hitLiq) {
      outcome = 'LIQUIDATED';
      exitPrice = liq;
      pnl = -margin;
    }
    if (outcome !== 'OPEN') {
      exitIndex = i;
      ticks.push({ price, pnl, equity: round(margin + pnl, 6) });
      break;
    }
    pnl = Math.max(unrealisedPnl(side, entry, price, notional), -margin);
    ticks.push({ price, pnl, equity: round(margin + pnl, 6) });
  }
  return { side, entry, leverage, margin, notional, liqPrice: liq, stopPrice: stop, ticks, outcome, exitIndex, exitPrice, pnl };
}
