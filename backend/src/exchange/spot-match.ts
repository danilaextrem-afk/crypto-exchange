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
  const validated = book.map((order) => {
    if (!identity(order.id) || !identity(order.accountId) || ids.has(order.id) ||
        typeof order.sequence !== 'bigint' || order.sequence <= 0n || sequences.has(order.sequence) ||
        (order.side !== 'BUY' && order.side !== 'SELL')) throw new RangeError('Invalid resting book');
    ids.add(order.id);
    sequences.add(order.sequence);
    return { order, price: positive(order.price), quantity: positive(order.remaining) };
  });
  // A crossed input book is inconsistent; do not create a settlement plan from it.
  type Maker = (typeof validated)[number];
  function priority(a: Maker, b: Maker): number {
    const priceOrder = a.order.side === 'SELL' ? a.price.cmp(b.price) : b.price.cmp(a.price);
    return priceOrder || (a.order.sequence < b.order.sequence ? -1 : a.order.sequence > b.order.sequence ? 1 : 0);
  }
  let bestBid: Maker | undefined;
  let bestAsk: Maker | undefined;
  for (const item of validated) {
    if (item.order.side === 'BUY') {
      if (!bestBid || priority(item, bestBid) < 0) bestBid = item;
    } else if (!bestAsk || priority(item, bestAsk) < 0) bestAsk = item;
  }
  if (bestBid && bestAsk && bestBid.price.gte(bestAsk.price)) throw new RangeError('Crossed resting book');

  const crosses = ({ order, price }: Maker) =>
    order.side !== incoming.side && (incoming.side === 'BUY' ? price.lte(limit) : price.gte(limit));
  const best = incoming.side === 'BUY' ? bestAsk : bestBid;
  const cancelledAll = (reason: SpotMatchPlan['reason']): SpotMatchPlan =>
    ({ fills: [], filled: '0', resting: '0', cancelled: requested.toString(), reason });
  let eligible: Maker[] = [];
  if (best && crosses(best)) {
    if (incoming.tif === 'POST_ONLY') return cancelledAll('POST_ONLY_WOULD_TRADE');
    // A single fill can finish the taker; otherwise retain the ordered multi-maker path.
    eligible = best.quantity.gte(requested) ? [best] : validated.filter(crosses).sort(priority);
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
