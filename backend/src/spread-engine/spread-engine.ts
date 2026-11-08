import { Decimal } from '../common/decimal.ts';
import type { Level } from '../order-book/order-book.ts';

export interface SpreadConfig {
  /** Percent subtracted from the raw bid (what VeltriX pays the user when the user SELLS). */
  readonly bidPercent: Decimal;
  /** Percent added to the raw ask (what the user pays when the user BUYS). */
  readonly askPercent: Decimal;
  readonly tickSize: Decimal;
  /** A raw market wider than this is considered broken and produces no quote. */
  readonly maxRawSpreadPercent: Decimal;
  /** Quotes built from data older than this are refused. */
  readonly maxAgeMs: number;
}

export interface RawTopOfBook {
  readonly bid: Level;
  readonly ask: Level;
  readonly exchangeTs: number;
  readonly receivedAt: number;
  readonly updateId: number;
}

export type QuoteFailureReason =
  | 'NO_BOOK'
  | 'STALE'
  | 'INVALID_PRICE'
  | 'CROSSED_MARKET'
  | 'RAW_SPREAD_TOO_WIDE'
  | 'QUOTE_NOT_POSITIVE';

export interface InternalQuote {
  readonly rawBid: Decimal;
  readonly rawAsk: Decimal;
  readonly rawBidSize: Decimal;
  readonly rawAskSize: Decimal;
  readonly bid: Decimal;
  readonly ask: Decimal;
  readonly bidMarkup: Decimal;
  readonly askMarkup: Decimal;
  readonly rawSpread: Decimal;
  readonly rawSpreadPercent: Decimal;
  readonly totalSpread: Decimal;
  readonly totalSpreadPercent: Decimal;
  readonly bidPercent: Decimal;
  readonly askPercent: Decimal;
  readonly tickSize: Decimal;
  readonly exchangeTs: number;
  readonly receivedAt: number;
  readonly updateId: number;
  readonly ageMs: number;
  readonly timestamp: number;
}

export type QuoteResult =
  | { readonly ok: true; readonly quote: InternalQuote }
  | { readonly ok: false; readonly reason: QuoteFailureReason; readonly message: string };

const HALF = Decimal.parse('0.5');
const PERCENT_DP = 6;

/**
 * Turns raw exchange prices into VeltriX prices.
 *
 *   VeltriX bid = floor_to_tick( raw bid * (1 - bidPercent/100) )   -> user SELLS at this price
 *   VeltriX ask = ceil_to_tick ( raw ask * (1 + askPercent/100) )   -> user BUYS  at this price
 *
 * Rounding always goes in VeltriX's favour, so the quoted spread is never narrower than configured.
 * Raw market prices are never modified in place; they are returned alongside the quote.
 */
export class SpreadEngine {
  readonly config: SpreadConfig;
  private readonly bidFactor: Decimal;
  private readonly askFactor: Decimal;

  constructor(config: SpreadConfig) {
    if (config.bidPercent.isNegative() || config.askPercent.isNegative()) throw new RangeError('Spread must not be negative');
    if (config.bidPercent.gte(Decimal.HUNDRED)) throw new RangeError('Bid spread must be below 100%');
    if (!config.tickSize.isPositive()) throw new RangeError('Tick size must be positive');
    this.config = config;
    this.bidFactor = Decimal.ONE.sub(config.bidPercent.percentOf(Decimal.ONE));
    this.askFactor = Decimal.ONE.add(config.askPercent.percentOf(Decimal.ONE));
  }

  /** VeltriX bid for a raw bid price, or null if it would not be a positive price. */
  quoteBidPrice(rawBid: Decimal): Decimal | null {
    const price = rawBid.mul(this.bidFactor).roundToStep(this.config.tickSize, 'floor');
    return price.isPositive() ? price : null;
  }

  quoteAskPrice(rawAsk: Decimal): Decimal | null {
    const price = rawAsk.mul(this.askFactor).roundToStep(this.config.tickSize, 'ceil');
    return price.isPositive() ? price : null;
  }

  /**
   * Applies the spread to a whole side of the book (for display). Levels that end up on the same
   * VeltriX price are merged. Levels that cannot be priced are dropped.
   */
  adjustLevels(side: 'bid' | 'ask', levels: readonly Level[]): Level[] {
    const out: Level[] = [];
    for (const level of levels) {
      const price = side === 'bid' ? this.quoteBidPrice(level.price) : this.quoteAskPrice(level.price);
      if (price === null) continue;
      const last = out[out.length - 1];
      if (last !== undefined && last.price.eq(price)) {
        out[out.length - 1] = { price, size: last.size.add(level.size) };
      } else {
        out.push({ price, size: level.size });
      }
    }
    return out;
  }

  buildQuote(top: RawTopOfBook | null, nowMs: number): QuoteResult {
    if (top === null) return { ok: false, reason: 'NO_BOOK', message: 'No order book available' };
    const ageMs = Math.max(0, nowMs - top.receivedAt);
    if (ageMs > this.config.maxAgeMs) {
      return { ok: false, reason: 'STALE', message: `Market data is ${ageMs} ms old (limit ${this.config.maxAgeMs} ms)` };
    }
    const rawBid = top.bid.price;
    const rawAsk = top.ask.price;
    if (!rawBid.isPositive() || !rawAsk.isPositive()) {
      return { ok: false, reason: 'INVALID_PRICE', message: 'Raw prices must be positive' };
    }
    if (rawBid.gte(rawAsk)) {
      return { ok: false, reason: 'CROSSED_MARKET', message: 'Raw bid is not below raw ask' };
    }
    const rawSpread = rawAsk.sub(rawBid);
    const rawMid = rawBid.add(rawAsk).mul(HALF);
    const rawSpreadPercent = rawSpread.mul(Decimal.HUNDRED).div(rawMid, PERCENT_DP, 'half-up');
    if (rawSpreadPercent.gt(this.config.maxRawSpreadPercent)) {
      return { ok: false, reason: 'RAW_SPREAD_TOO_WIDE', message: `Raw spread ${rawSpreadPercent.toString()}% exceeds the allowed maximum` };
    }
    const bid = this.quoteBidPrice(rawBid);
    const ask = this.quoteAskPrice(rawAsk);
    if (bid === null || ask === null || bid.gte(ask)) {
      return { ok: false, reason: 'QUOTE_NOT_POSITIVE', message: 'Computed quote is not valid' };
    }
    const totalSpread = ask.sub(bid);
    const mid = bid.add(ask).mul(HALF);
    return {
      ok: true,
      quote: {
        rawBid,
        rawAsk,
        rawBidSize: top.bid.size,
        rawAskSize: top.ask.size,
        bid,
        ask,
        bidMarkup: rawBid.sub(bid),
        askMarkup: ask.sub(rawAsk),
        rawSpread,
        rawSpreadPercent,
        totalSpread,
        totalSpreadPercent: totalSpread.mul(Decimal.HUNDRED).div(mid, PERCENT_DP, 'half-up'),
        bidPercent: this.config.bidPercent,
        askPercent: this.config.askPercent,
        tickSize: this.config.tickSize,
        exchangeTs: top.exchangeTs,
        receivedAt: top.receivedAt,
        updateId: top.updateId,
        ageMs,
        timestamp: nowMs,
      },
    };
  }
}
