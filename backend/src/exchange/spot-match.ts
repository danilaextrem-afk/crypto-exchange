/**
 * Independent VeltriX spot matching primitive. No venue calls, balances or side effects.
 * Caller must supply a single symbol's locked book and atomically persist settlement,
 * maker changes, taker result and events. This is not a production execution endpoint.
 */
import { Decimal, minDecimal } from '../common/decimal.ts';

export type SpotSide = 'BUY' | 'SELL';
export type SpotTif = 'GTC' | 'IOC' | 'FOK' | 'POST_ONLY';
export interface RestingSpotOrder {
  readonly id: string;
  readonly accountId: string;
  readonly side: SpotSide;
  readonly price: string;
  readonly remaining: string;
  /** Monotonically increasing persisted acceptance sequence, unique per market. */
  readonly sequence: bigint;
}
export interface IncomingSpotOrder {
  readonly id: string;
  readonly accountId: string;
  readonly side: SpotSide;
  readonly quantity: string;
  readonly limitPrice: string;
  readonly tif: SpotTif;
}
export interface SpotFill {
  readonly makerId: string;
  readonly takerId: string;
  readonly price: string;
  readonly quantity: string;
  readonly makerRemaining: string;
}
export interface SpotMatchPlan {
  readonly fills: readonly SpotFill[];
  readonly filled: string;
  readonly resting: string;
  readonly cancelled: string;
  readonly reason: 'COMPLETE' | 'RESTING' | 'IOC_REMAINDER' | 'FOK_UNFILLED' | 'POST_ONLY_WOULD_TRADE' | 'SELF_TRADE_PREVENTED';
}
function positive(value: string): Decimal {
  const parsed = Decimal.tryParse(value);
  if (parsed === null || !parsed.isPositive()) throw new RangeError('Invalid positive spot decimal');
  return parsed;
}
function identity(value: string): boolean {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && value.trim() === value;
}

export function planSpotMatch(incoming: IncomingSpotOrder, book: readonly RestingSpotOrder[]): SpotMatchPlan {
  const requested = positive(incoming.quantity);
  const limit = positive(incoming.limitPrice);
  if (!identity(incoming.id) || !identity(incoming.accountId) ||
      (incoming.side !== 'BUY' && incoming.side !== 'SELL') ||
      !['GTC', 'IOC', 'FOK', 'POST_ONLY'].includes(incoming.tif)) throw new RangeError('Invalid incoming order');
  const ids = new Set<string>([incoming.id]);
  const sequences = new Set<bigint>();
  // Repeated levels and quantities are common in a deep book. Reuse only
  // validated positive values, within this invocation, with a bounded cache.
  const parsed = new Map<string, Decimal>();
  const lookup = (value: string): Decimal => {
    const prior = parsed.get(value);
    if (prior !== undefined) return prior;
    const decimal = positive(value);
    if (parsed.size < 256) parsed.set(value, decimal);
    return decimal;
  };
  type Candidate = { order: RestingSpotOrder; price: Decimal; quantity: Decimal };
  const eligible: Candidate[] = [];
  let best: Candidate | undefined;
  function compare(a: Candidate, b: Candidate): number {
    const priceOrder = incoming.side === 'BUY' ? a.price.cmp(b.price) : b.price.cmp(a.price);
    return priceOrder || (a.order.sequence < b.order.sequence ? -1 : a.order.sequence > b.order.sequence ? 1 : 0);
  }
  let bestBid: Decimal | undefined;
  let bestAsk: Decimal | undefined;
  // Validate the ENTIRE book, including orders that will never execute.
  for (const order of book) {
    if (!identity(order.id) || !identity(order.accountId) || ids.has(order.id) ||
        typeof order.sequence !== 'bigint' || order.sequence <= 0n || sequences.has(order.sequence) ||
        (order.side !== 'BUY' && order.side !== 'SELL')) throw new RangeError('Invalid resting book');
    ids.add(order.id);
    sequences.add(order.sequence);
    const price = lookup(order.price);
    const quantity = lookup(order.remaining);
    if (order.side === 'BUY' && (bestBid === undefined || price.gt(bestBid))) bestBid = price;
    if (order.side === 'SELL' && (bestAsk === undefined || price.lt(bestAsk))) bestAsk = price;
    if (order.side !== incoming.side && (incoming.side === 'BUY' ? price.lte(limit) : price.gte(limit))) {
      const candidate = { order, price, quantity };
      if (!best || compare(candidate, best) < 0) best = candidate;
      eligible.push(candidate);
    }
  }
  // A crossed input book is inconsistent; do not create a settlement plan from it.
  if (bestBid !== undefined && bestAsk !== undefined && bestBid.gte(bestAsk)) throw new RangeError('Crossed resting book');

  const cancelledAll = (reason: SpotMatchPlan['reason']): SpotMatchPlan =>
    ({ fills: [], filled: '0', resting: '0', cancelled: requested.toString(), reason });
  if (incoming.tif === 'POST_ONLY' && eligible.length > 0) return cancelledAll('POST_ONLY_WOULD_TRADE');

  // The best maker alone decides a small taker or immediate self-trade.
  // Multi-maker sweeps use exactly the same ordering as the linear scan.
  if (best && (best.quantity.gte(requested) || best.order.accountId === incoming.accountId)) {
    eligible.length = 1;
    eligible[0] = best;
  } else {
    eligible.sort(compare);
  }
  let remaining = requested;
  const fills: SpotFill[] = [];
  let selfTrade = false;
  for (const maker of eligible) {
    if (remaining.isZero()) break;
    // Cancel the unfilled taker remainder; never skip an own maker and violate priority.
    if (maker.order.accountId === incoming.accountId) { selfTrade = true; break; }
    const quantity = minDecimal(remaining, maker.quantity);
    remaining = remaining.sub(quantity);
    fills.push({ makerId: maker.order.id, takerId: incoming.id, price: maker.price.toString(),
      quantity: quantity.toString(), makerRemaining: maker.quantity.sub(quantity).toString() });
  }
  // FOK must be atomic, including when self-trade prevention blocks full execution.
  if (incoming.tif === 'FOK' && !remaining.isZero()) return cancelledAll('FOK_UNFILLED');
  const filled = requested.sub(remaining).toString();
  if (remaining.isZero()) return { fills, filled, resting: '0', cancelled: '0', reason: 'COMPLETE' };
  if (selfTrade || incoming.tif === 'IOC') return { fills, filled, resting: '0', cancelled: remaining.toString(),
    reason: selfTrade ? 'SELF_TRADE_PREVENTED' : 'IOC_REMAINDER' };
  return { fills, filled, resting: remaining.toString(), cancelled: '0', reason: 'RESTING' };
}
