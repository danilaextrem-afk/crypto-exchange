import { Decimal, minDecimal } from '../common/decimal.ts';
import type { OrderSide } from '../contracts/api-types.ts';
import type { Level } from '../order-book/order-book.ts';
import type { SpreadEngine } from '../spread-engine/spread-engine.ts';

/**
 * Pure execution planning for a DEMO market order (no I/O, no state). Moved unchanged from the
 * stage 13 engine so the verified rounding rules stay identical:
 *  1. take the RAW exchange depth and apply the VeltriX spread to every level
 *     (buy: raw ask + spread, rounded up to tick; sell: raw bid - spread, rounded down to tick);
 *  2. consume levels best-first until the quantity is filled, liquidity is exhausted, or the
 *     slippage limit would be exceeded (that is what produces partial fills);
 *  3. per level: buy notional rounded up, sell notional rounded down, to the quote precision;
 *     quantities are floored to the quantity step, so dust below the step is never filled.
 */
export interface PlannedFill {
  readonly rawPrice: Decimal;
  readonly price: Decimal;
  readonly quantity: Decimal;
  readonly notional: Decimal;
  readonly spreadCost: Decimal;
  readonly marketNotional: Decimal;
}

export interface ExecutionPlan {
  readonly fills: PlannedFill[];
  readonly filledQuantity: Decimal;
  readonly notional: Decimal;
  readonly spreadCost: Decimal;
  readonly marketNotional: Decimal;
}

export function planExecution(input: {
  readonly side: OrderSide;
  readonly quantity: Decimal;
  readonly rawLevels: readonly Level[];
  readonly slippagePercent: Decimal;
  readonly spread: SpreadEngine;
  readonly qtyStep: Decimal;
  readonly precision: number;
  /**
   * Limit orders (Phase 5): the worst VeltriX price allowed, instead of the slippage limit.
   * Levels beyond it are not consumed; nothing at all is filled when the best level is beyond it.
   */
  readonly limitPrice?: Decimal;
}): ExecutionPlan {
  const { side, quantity, rawLevels, slippagePercent, spread, qtyStep, precision } = input;
  const fills: PlannedFill[] = [];
  let remaining = quantity;
  let filledQuantity = Decimal.ZERO;
  let notional = Decimal.ZERO;
  let spreadCost = Decimal.ZERO;
  let marketNotional = Decimal.ZERO;
  let limit: Decimal | null = input.limitPrice ?? null;

  for (const level of rawLevels) {
    if (remaining.isZero()) break;
    const price = side === 'BUY' ? spread.quoteAskPrice(level.price) : spread.quoteBidPrice(level.price);
    if (price === null) break;
    if (limit === null) {
      const factor =
        side === 'BUY' ? Decimal.ONE.add(slippagePercent.percentOf(Decimal.ONE)) : Decimal.ONE.sub(slippagePercent.percentOf(Decimal.ONE));
      limit = price.mul(factor); // reference = best VeltriX price
    }
    if (side === 'BUY' ? price.gt(limit) : price.lt(limit)) break;

    const available = level.size.roundToStep(qtyStep, 'floor');
    const quantityHere = minDecimal(remaining, available);
    if (!quantityHere.isPositive()) continue;

    const levelNotional = quantityHere.mul(price).roundToScale(precision, side === 'BUY' ? 'ceil' : 'floor');
    const levelMarket = quantityHere.mul(level.price).roundToScale(precision, 'half-up');
    const cost = (side === 'BUY' ? price.sub(level.price) : level.price.sub(price)).mul(quantityHere).roundToScale(precision, 'half-up');
    fills.push({ rawPrice: level.price, price, quantity: quantityHere, notional: levelNotional, spreadCost: cost, marketNotional: levelMarket });
    remaining = remaining.sub(quantityHere);
    filledQuantity = filledQuantity.add(quantityHere);
    notional = notional.add(levelNotional);
    spreadCost = spreadCost.add(cost);
    marketNotional = marketNotional.add(levelMarket);
  }
  return { fills, filledQuantity, notional, spreadCost, marketNotional };
}

/**
 * Average-cost position accounting (fees included in the cost of a buy and deducted from the
 * proceeds of a sell), shared by the ledger and its tests.
 */
export interface PositionState {
  readonly quantity: Decimal;
  readonly costBasis: Decimal;
  readonly realizedPnl: Decimal;
}

export function applyFillToPosition(
  position: PositionState,
  fill: { side: OrderSide; quantity: Decimal; notional: Decimal; fee: Decimal },
  precision: number,
): PositionState {
  if (fill.side === 'BUY') {
    return { quantity: position.quantity.add(fill.quantity), costBasis: position.costBasis.add(fill.notional).add(fill.fee), realizedPnl: position.realizedPnl };
  }
  const held = position.quantity;
  const sold = minDecimal(fill.quantity, held);
  let costSold = held.isPositive() ? (sold.eq(held) ? position.costBasis : position.costBasis.mul(sold).div(held, precision, 'half-up')) : Decimal.ZERO;
  if (costSold.gt(position.costBasis)) costSold = position.costBasis;
  const proceeds = fill.notional.sub(fill.fee);
  const quantity = held.sub(sold);
  return {
    quantity,
    costBasis: quantity.isZero() ? Decimal.ZERO : position.costBasis.sub(costSold),
    realizedPnl: position.realizedPnl.add(proceeds.sub(costSold)),
  };
}
