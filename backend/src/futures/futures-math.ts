/**
 * Futures simulator — pure arithmetic (no I/O, no state). DEMO only: virtual funds, no exchange.
 *
 * Model: linear USDT-margined perpetual-style position, ISOLATED margin. Everything is exact decimal
 * arithmetic (the same `Decimal` as demo-trading); rounding always goes against the user, so a
 * rounding dust can never create money:
 *
 *   notional           = quantity × entry                         (rounded half-up to the quote precision)
 *   initial margin     = notional / leverage                      (rounded UP)
 *   fee                = notional × fee% / 100                    (rounded UP; the demo-trading fee model)
 *   maintenance margin = entry notional × MAINTENANCE_MARGIN_PERCENT / 100 (rounded UP)
 *   PnL (long)         = (price − entry) × quantity               (rounded DOWN)
 *   PnL (short)        = (entry − price) × quantity               (rounded DOWN)
 *   liquidation price  long  = entry × (leverage − 1 + leverage × mmr) / leverage   (rounded UP to the tick)
 *                      short = entry × (leverage + 1 − leverage × mmr) / leverage   (rounded DOWN to the tick)
 *   margin ratio       = maintenance margin / (margin + unrealized PnL) × 100, capped at 100 (= liquidation)
 *
 * The liquidation price is exactly the price at which margin + PnL equals the maintenance margin, so
 * the risk indicator and the liquidation trigger always agree.
 */
import { Decimal, maxDecimal } from '../common/decimal.ts';

export type FuturesSide = 'LONG' | 'SHORT';
export const FUTURES_SIDES: readonly FuturesSide[] = ['LONG', 'SHORT'];
export const MIN_LEVERAGE = 1;
export const MAX_LEVERAGE = 20;
/** Maintenance margin rate, % of the entry notional. */
export const MAINTENANCE_MARGIN_PERCENT = Decimal.parse('0.5');
export type RiskLevel = 'LOW' | 'MEDIUM' | 'HIGH';

export function isValidLeverage(value: number): boolean {
  return Number.isInteger(value) && value >= MIN_LEVERAGE && value <= MAX_LEVERAGE;
}

export interface Sizing {
  readonly quantity: Decimal;
  readonly notional: Decimal;
  readonly initialMargin: Decimal;
}

/** The position a margin amount buys: quantity is floored to the step, so dust is never opened. */
export function sizeFromMargin(input: { margin: Decimal; leverage: number; entryPrice: Decimal; qtyStep: Decimal; precision: number }): Sizing {
  const { margin, leverage, entryPrice, qtyStep, precision } = input;
  const budget = margin.mul(Decimal.fromInt(leverage));
  const quantity = budget.div(entryPrice, 12, 'floor').roundToStep(qtyStep, 'floor');
  const notional = quantity.mul(entryPrice).roundToScale(precision, 'half-up');
  const initialMargin = notional.div(Decimal.fromInt(leverage), precision, 'ceil');
  return { quantity, notional, initialMargin };
}

export function feeOf(notional: Decimal, feePercent: Decimal, precision: number): Decimal {
  return notional.percentOf(feePercent).roundToScale(precision, 'ceil');
}

export function maintenanceMargin(entryNotional: Decimal, precision: number): Decimal {
  return entryNotional.percentOf(MAINTENANCE_MARGIN_PERCENT).roundToScale(precision, 'ceil');
}

export function pnlOf(side: FuturesSide, entry: Decimal, price: Decimal, quantity: Decimal, precision: number): Decimal {
  const move = side === 'LONG' ? price.sub(entry) : entry.sub(price);
  return move.mul(quantity).roundToScale(precision, 'floor');
}

export function liquidationPrice(side: FuturesSide, entry: Decimal, leverage: number, tick: Decimal): Decimal {
  const lev = Decimal.fromInt(leverage);
  const loaded = lev.mul(MAINTENANCE_MARGIN_PERCENT).div(Decimal.HUNDRED, 12, 'half-up');
  if (side === 'LONG') {
    const factor = lev.sub(Decimal.ONE).add(loaded);
    return entry.mul(factor).div(lev, 12, 'ceil').roundToStep(tick, 'ceil');
  }
  const factor = lev.add(Decimal.ONE).sub(loaded);
  return entry.mul(factor).div(lev, 12, 'floor').roundToStep(tick, 'floor');
}

/** The price has reached the liquidation price: LONG closes at the bid, SHORT at the ask. */
export function isLiquidated(side: FuturesSide, closePrice: Decimal, liqPrice: Decimal): boolean {
  return side === 'LONG' ? closePrice.lte(liqPrice) : closePrice.gte(liqPrice);
}

/** Share of the margin released by closing `part` of `total` (rounded down; the last close takes the rest). */
export function marginShare(margin: Decimal, part: Decimal, total: Decimal, precision: number): Decimal {
  if (part.gte(total)) return margin;
  return margin.mul(part).div(total, precision, 'floor');
}

/** maintenance / equity in %, 2 decimals; 100 = liquidation. Equity at or below the maintenance margin → 100. */
export function marginRatioPercent(maintenance: Decimal, margin: Decimal, unrealizedPnl: Decimal): Decimal {
  const equity = margin.add(unrealizedPnl);
  if (!equity.isPositive() || equity.lte(maintenance)) return Decimal.HUNDRED;
  return maintenance.mul(Decimal.HUNDRED).div(equity, 2, 'ceil');
}

export function riskLevel(ratioPercent: Decimal): RiskLevel {
  if (ratioPercent.gte(Decimal.fromInt(60))) return 'HIGH';
  if (ratioPercent.gte(Decimal.fromInt(30))) return 'MEDIUM';
  return 'LOW';
}

export interface CloseSettlement {
  /** Margin released from the position. */
  readonly marginReturned: Decimal;
  /** PnL credited (never below −marginReturned: the loss is capped at the isolated margin). */
  readonly pnl: Decimal;
  /** Close fee actually charged (never more than what the close pays out). */
  readonly fee: Decimal;
  /** What lands in the free balance: marginReturned + pnl − fee, never negative. */
  readonly net: Decimal;
  /** The raw PnL before the cap. */
  readonly rawPnl: Decimal;
}

export function settleClose(input: { marginReturned: Decimal; rawPnl: Decimal; fee: Decimal }): CloseSettlement {
  const { marginReturned, rawPnl } = input;
  const pnl = maxDecimal(rawPnl, marginReturned.neg());
  const payout = marginReturned.add(pnl);
  const fee = input.fee.gt(payout) ? payout : input.fee;
  return { marginReturned, pnl, fee, net: payout.sub(fee), rawPnl };
}

// ------------------------------------------------------------------ stop loss / take profit

/** The price a position would close at now: LONG at the bid, SHORT at the ask. */
export type ProtectionKind = 'STOP_LOSS' | 'TAKE_PROFIT';

/**
 * LONG: liquidation < stop loss < mark. SHORT: mark < stop loss < liquidation. A stop loss on the far side of
 * the liquidation price could never fire (the liquidation comes first), so it is refused.
 */
export function stopLossValid(side: FuturesSide, liq: Decimal, mark: Decimal, stopLoss: Decimal): boolean {
  return side === 'LONG' ? stopLoss.gt(liq) && stopLoss.lt(mark) : stopLoss.lt(liq) && stopLoss.gt(mark);
}

/** LONG: take profit above the mark. SHORT: below the mark (and above zero). */
export function takeProfitValid(side: FuturesSide, mark: Decimal, takeProfit: Decimal): boolean {
  return takeProfit.isPositive() && (side === 'LONG' ? takeProfit.gt(mark) : takeProfit.lt(mark));
}

/** The close price (bid for LONG, ask for SHORT) has reached the stop loss. */
export function isStopLossHit(side: FuturesSide, closePrice: Decimal, stopLoss: Decimal): boolean {
  return side === 'LONG' ? closePrice.lte(stopLoss) : closePrice.gte(stopLoss);
}

/** The close price has reached the take profit. */
export function isTakeProfitHit(side: FuturesSide, closePrice: Decimal, takeProfit: Decimal): boolean {
  return side === 'LONG' ? closePrice.gte(takeProfit) : closePrice.lte(takeProfit);
}

/** Margin as a share of the equity in %, 2 decimals rounded up; 0 for an empty account. */
export function marginSharePercent(totalMargin: Decimal, equity: Decimal): Decimal {
  if (!equity.isPositive()) return totalMargin.isPositive() ? Decimal.HUNDRED : Decimal.ZERO;
  return totalMargin.mul(Decimal.HUNDRED).div(equity, 2, 'ceil');
}
