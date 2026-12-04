import { Decimal } from '../common/decimal.ts';
import { AppError, ErrorCodes } from '../common/errors.ts';
import type { DemoOrder, OrderSide, OrderType } from '../contracts/api-types.ts';

/**
 * Phase 11: conditional DEMO orders (pure rules, tested on their own).
 *
 * The trigger watches the VeltriX price of the order's side — the price the order would trade at:
 * SELL watches the bid, BUY the ask. Rules (as on spot exchanges):
 *  - STOP_MARKET (Stop Loss): SELL triggers when the price FALLS to the stop (stop below the bid now),
 *    BUY when it RISES to it (stop above the ask now);
 *  - TAKE_PROFIT: the opposite — SELL when the price RISES to the stop, BUY when it FALLS;
 *  - STOP_LIMIT: either way; the direction is fixed at placement from where the stop is now.
 * A stop exactly at the current price is refused: it would trigger at once (use a market/limit order).
 */
export type Conditional = Extract<OrderType, 'STOP_MARKET' | 'STOP_LIMIT' | 'TAKE_PROFIT'>;
export type Trigger = 'UP' | 'DOWN';

export function isConditional(type: OrderType | undefined): type is Conditional {
  return type === 'STOP_MARKET' || type === 'STOP_LIMIT' || type === 'TAKE_PROFIT';
}

/** The price a conditional order watches: SELL → bid, BUY → ask. */
export function watchedPrice(side: OrderSide, quote: { bid: Decimal; ask: Decimal }): Decimal {
  return side === 'SELL' ? quote.bid : quote.ask;
}

/** Direction of the trigger, or an INVALID_PRICE error that says where the stop must be. */
export function triggerFor(type: Conditional, side: OrderSide, stop: Decimal, current: Decimal): Trigger {
  if (stop.eq(current)) throw new AppError(ErrorCodes.INVALID_PRICE, 'stopPrice equals the current price: the order would trigger at once', 400, { current: current.toString() });
  const up = stop.gt(current);
  if (type === 'STOP_LIMIT') return up ? 'UP' : 'DOWN';
  const wantUp = (type === 'STOP_MARKET') === (side === 'BUY');
  if (wantUp !== up) {
    const where = wantUp ? 'above' : 'below';
    const name = type === 'STOP_MARKET' ? 'Stop Loss / Stop-Market' : 'Take Profit';
    throw new AppError(ErrorCodes.INVALID_PRICE, `${name} ${side} needs stopPrice ${where} the current price ${current.toString()}`, 400, { current: current.toString(), side: where });
  }
  return wantUp ? 'UP' : 'DOWN';
}

/** Has the watched price reached the stop? */
export function triggerHit(trigger: Trigger, stop: Decimal, price: Decimal): boolean {
  return trigger === 'UP' ? price.gte(stop) : price.lte(stop);
}

/**
 * Worst price a triggered STOP_MARKET / TAKE_PROFIT accepts: the stop moved by the slippage bound
 * against the order (BUY up, SELL down), on the tick grid. What the book can not fill within it waits
 * there as a limit — the order never trades at an unbounded price.
 */
export function slippageBound(side: OrderSide, stop: Decimal, slippagePercent: Decimal, tick: Decimal): Decimal {
  const move = stop.percentOf(slippagePercent);
  return side === 'BUY' ? stop.add(move).roundToStep(tick, 'ceil') : stop.sub(move).roundToStep(tick, 'floor');
}

/** An order that still waits for its trigger. */
export function waitingForTrigger(order: DemoOrder): boolean {
  return isConditional(order.type) && order.triggered === false;
}

/** Russian label of a type, for notes and notifications. */
export const TYPE_LABEL: Record<OrderType, string> = {
  MARKET: 'рыночная',
  LIMIT: 'лимитная',
  STOP_MARKET: 'стоп-маркет',
  STOP_LIMIT: 'стоп-лимит',
  TAKE_PROFIT: 'тейк-профит',
};

/**
 * Phase 12: what wakes an open order up — one price level and the side it is crossed from. The
 * matching round asks the database for the orders whose level the current price has reached, instead
 * of reading every open order.
 *  - waiting for its trigger: the stop price, from the side the trigger says;
 *  - resting as a limit (a plain limit order, or a conditional one that has triggered): a purchase
 *    wakes when the ask comes DOWN to the limit, a sale when the bid comes UP to it.
 * The number is a pre-filter only (a double); the decision is made on exact decimals afterwards.
 */
export function wakeOf(order: DemoOrder): { dir: Trigger; price: number } | null {
  if (!order.open) return null;
  if (waitingForTrigger(order)) {
    const stop = Number(order.stopPrice);
    return Number.isFinite(stop) ? { dir: order.trigger ?? 'UP', price: stop } : null;
  }
  const limit = Number(order.limitPrice);
  if (!Number.isFinite(limit)) return null;
  return { dir: order.side === 'BUY' ? 'DOWN' : 'UP', price: limit };
}
