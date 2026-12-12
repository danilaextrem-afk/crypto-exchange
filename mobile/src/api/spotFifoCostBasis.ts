import { parseDecimal, mul, toPlainString } from '../features/converter/utils/decimal.ts';
import type { Decimal } from '../features/converter/utils/decimal.ts';
import { parseIndependentSpotExecutions } from './independentSpotAccount.ts';
import type { IndependentSpotExecutionPage } from './independentSpotAccount.ts';
import type { IndependentSpotMarket } from './independentSpot.ts';

type Market = Pick<IndependentSpotMarket, 'symbol' | 'base' | 'quote'>;
type OpeningLot = { quantity: string; quoteCost: string | null };
type Mark = { symbol: string; price: string; executedAt: number };
export interface SpotFifoInput {
  market: Market;
  // Must be authenticated, ledger-reconciled evidence from a single server snapshot.
  // Never set this based only on a page having no next cursor.
  verifiedCompleteHistory: boolean;
  openingLots: readonly OpeningLot[]; // oldest first; null cost means unknown, not free
  executions: IndependentSpotExecutionPage; // newest first, both sides and roles, for this market
  closingQuantity: string; // available + locked base asset at same snapshot
  serverTime: number;
  mark: Mark | null;
}
type Failure = 'UNVERIFIED_HISTORY' | 'INVALID_INPUT' | 'UNSUPPORTED_FEE' | 'INSUFFICIENT_INVENTORY' | 'BALANCE_MISMATCH';
type Lot = { quantity: bigint; consumed: bigint; cost: bigint | null };

const MARK_MAX_AGE = 86_400_000;
const DECIMAL = /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/;
const ASSET = /^[A-Z0-9]{1,16}$/;
function amount(value: unknown): Decimal | null {
  return typeof value === 'string' && value.length <= 100 && DECIMAL.test(value) ? parseDecimal(value) : null;
}
function timestamp(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
}
function scaled(value: Decimal, scale: number): bigint {
  return value.units * 10n ** BigInt(scale - value.scale);
}
function plain(value: bigint, scale: number): string {
  const sign = value < 0n ? '-' : '';
  let magnitude = value < 0n ? -value : value;
  while (scale > 0 && magnitude % 10n === 0n) { magnitude /= 10n; scale--; }
  return sign + toPlainString({ units: magnitude, scale });
}
function fail(reason: Failure) { return { kind: 'unavailable' as const, reason }; }

/**
 * Bounded FIFO model for a single sandbox market. Does not read or mutate balances.
 * Allocates partial-lot cost and sale proceeds by cumulative integer division;
 * the final slice retains any remainder, so the full original cost is conserved.
 */
export function spotFifoCostBasis(input: SpotFifoInput) {
  const { market, openingLots, executions, closingQuantity, serverTime, mark } = input;
  if (input.verifiedCompleteHistory !== true || executions.nextCursor !== null) return fail('UNVERIFIED_HISTORY');
  if (!ASSET.test(market.base) || !ASSET.test(market.quote) || market.base === market.quote ||
      market.symbol !== market.base + market.quote || !timestamp(serverTime) ||
      openingLots.length > 200) return fail('INVALID_INPUT');
  const closing = amount(closingQuantity);
  const page = parseIndependentSpotExecutions(executions, null, 200, { symbol: market.symbol });
  if (!closing || !page) return fail('INVALID_INPUT');

  const openings: { quantity: Decimal; cost: Decimal | null }[] = [];
  for (const row of openingLots) {
    const quantity = amount(row.quantity);
    const cost = row.quoteCost === null ? null : amount(row.quoteCost);
    if (!quantity || quantity.units === 0n || (row.quoteCost !== null && cost === null)) return fail('INVALID_INPUT');
    openings.push({ quantity, cost });
  }
  const trades = [...page.items].reverse().map(row => ({
    row, quantity: amount(row.quantity)!, fee: amount(row.fee)!,
    gross: mul(amount(row.quantity)!, amount(row.price)!),
  }));
  if (trades.some(trade => trade.row.executedAt > serverTime)) return fail('INVALID_INPUT');

  const candidate = mark && mark.symbol === market.symbol && timestamp(mark.executedAt) &&
    mark.executedAt <= serverTime && serverTime - mark.executedAt <= MARK_MAX_AGE ? amount(mark.price) : null;
  const markPrice = candidate && candidate.units > 0n ? candidate : null;
  const quantityScale = Math.max(closing.scale, ...openings.map(row => row.quantity.scale),
    ...trades.map(trade => Math.max(trade.quantity.scale, trade.row.side === 'BUY' ? trade.fee.scale : 0)));
  // Preserve all input precision; allow at least 12 fractional quote digits for proportional allocations.
  const quoteScale = Math.max(12, ...openings.map(row => row.cost?.scale ?? 0),
    ...trades.map(trade => Math.max(trade.gross.scale, trade.row.side === 'SELL' ? trade.fee.scale : 0)));
  const lots: Lot[] = openings.map(row => ({ quantity: scaled(row.quantity, quantityScale),
    consumed: 0n, cost: row.cost === null ? null : scaled(row.cost, quoteScale) }));
  let first = 0;
  let knownSold = 0n;
  let unknownSold = 0n;
  let knownRealized = 0n;
  let allocatedWithRounding = false;
  function share(total: bigint, quantity: bigint, slice: bigint): bigint {
    const numerator = total * slice;
    if (numerator % quantity !== 0n) allocatedWithRounding = true;
    return numerator / quantity;
  }

  for (const trade of trades) {
    const buy = trade.row.side === 'BUY';
    const expectedFeeAsset = buy ? market.base : market.quote;
    if (trade.fee.units !== 0n && trade.row.feeAsset !== expectedFeeAsset) return fail('UNSUPPORTED_FEE');
    const quantity = scaled(trade.quantity, quantityScale);
    const gross = scaled(trade.gross, quoteScale);
    if (buy) {
      const credit = quantity - scaled(trade.fee, quantityScale);
      if (credit <= 0n) return fail('UNSUPPORTED_FEE');
      lots.push({ quantity: credit, consumed: 0n, cost: gross });
      continue;
    }
    const proceeds = gross - scaled(trade.fee, quoteScale);
    if (proceeds < 0n) return fail('UNSUPPORTED_FEE');
    let remaining = quantity;
    while (remaining > 0n) {
      const lot = lots[first];
      if (!lot) return fail('INSUFFICIENT_INVENTORY');
      const available = lot.quantity - lot.consumed;
      const take = available < remaining ? available : remaining;
      const soldBefore = quantity - remaining;
      const allocatedProceeds = share(proceeds, quantity, soldBefore + take) - share(proceeds, quantity, soldBefore);
      if (lot.cost === null) unknownSold += take;
      else {
        const allocatedCost = share(lot.cost, lot.quantity, lot.consumed + take) - share(lot.cost, lot.quantity, lot.consumed);
        knownSold += take;
        knownRealized += allocatedProceeds - allocatedCost;
      }
      lot.consumed += take;
      remaining -= take;
      if (lot.consumed === lot.quantity) first++;
    }
  }
  let knownRemaining = 0n;
  let unknownRemaining = 0n;
  let remainingKnownCost = 0n;
  for (const lot of lots.slice(first)) {
    const remaining = lot.quantity - lot.consumed;
    if (lot.cost === null) unknownRemaining += remaining;
    else {
      knownRemaining += remaining;
      remainingKnownCost += lot.cost - share(lot.cost, lot.quantity, lot.consumed);
    }
  }
  const total = knownRemaining + unknownRemaining;
  if (total !== scaled(closing, quantityScale)) return fail('BALANCE_MISMATCH');
  // A new mark must never change realized cost allocations or their precision.
  let unrealized: string | null = total === 0n ? '0' : null;
  if (total > 0n && unknownRemaining === 0n && markPrice) {
    const markedValue = mul(closing, markPrice);
    const markScale = Math.max(quoteScale, markedValue.scale);
    unrealized = plain(scaled(markedValue, markScale) - remainingKnownCost * 10n ** BigInt(markScale - quoteScale), markScale);
  }
  return {
    kind: 'ready' as const, symbol: market.symbol, baseAsset: market.base, quoteAsset: market.quote,
    realized: unknownSold === 0n ? plain(knownRealized, quoteScale) : null,
    knownRealized: knownSold > 0n ? plain(knownRealized, quoteScale) : null,
    unknownSoldQuantity: plain(unknownSold, quantityScale),
    knownRemainingQuantity: plain(knownRemaining, quantityScale),
    unknownRemainingQuantity: plain(unknownRemaining, quantityScale),
    remainingKnownCost: plain(remainingKnownCost, quoteScale),
    unrealized, markTime: markPrice && mark ? mark.executedAt : null,
    quoteScale, allocatedWithRounding,
  };
}
