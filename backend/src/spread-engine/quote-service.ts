import type { Clock } from '../common/clock.ts';
import type { MarketDataSource } from '../market-data/market-data-service.ts';
import type { Level } from '../order-book/order-book.ts';
import type { InternalQuote, QuoteFailureReason, SpreadEngine } from './spread-engine.ts';

export type QuoteFailure = { readonly ok: false; readonly reason: QuoteFailureReason; readonly message: string };

export interface ExecutionContext {
  readonly ok: true;
  readonly quote: InternalQuote;
  /** Raw exchange levels, best first. The demo engine walks these and applies the spread per level. */
  readonly rawBids: readonly Level[];
  readonly rawAsks: readonly Level[];
}

export interface BookView {
  readonly ok: true;
  readonly quote: InternalQuote;
  readonly rawBids: readonly Level[];
  readonly rawAsks: readonly Level[];
  readonly quotedBids: readonly Level[];
  readonly quotedAsks: readonly Level[];
  readonly updateId: number;
}

/** Glue between live market data and the spread engine. Only `live` data produces quotes. */
export class QuoteService {
  private readonly market: MarketDataSource;
  private readonly spread: SpreadEngine;
  private readonly clock: Clock;
  private readonly maxExecutionDepth: number;

  constructor(market: MarketDataSource, spread: SpreadEngine, clock: Clock, maxExecutionDepth: number) {
    this.market = market;
    this.spread = spread;
    this.clock = clock;
    this.maxExecutionDepth = maxExecutionDepth;
  }

  getQuote(): { readonly ok: true; readonly quote: InternalQuote } | QuoteFailure {
    const state = this.market.getState();
    if (state.status === 'stale') return { ok: false, reason: 'STALE', message: 'Market data is stale' };
    if (state.status !== 'live') return { ok: false, reason: 'NO_BOOK', message: `Market data is ${state.status}` };
    return this.spread.buildQuote(this.market.getTopOfBook(), this.clock.now());
  }

  getExecutionContext(): ExecutionContext | QuoteFailure {
    const result = this.getQuote();
    if (!result.ok) return result;
    const book = this.market.getBookSnapshot(this.maxExecutionDepth);
    if (book === null) return { ok: false, reason: 'NO_BOOK', message: 'No order book available' };
    return { ok: true, quote: result.quote, rawBids: book.bids, rawAsks: book.asks };
  }

  getBookView(depth: number): BookView | QuoteFailure {
    const result = this.getQuote();
    if (!result.ok) return result;
    const book = this.market.getBookSnapshot(depth);
    if (book === null) return { ok: false, reason: 'NO_BOOK', message: 'No order book available' };
    return {
      ok: true,
      quote: result.quote,
      rawBids: book.bids,
      rawAsks: book.asks,
      quotedBids: this.spread.adjustLevels('bid', book.bids),
      quotedAsks: this.spread.adjustLevels('ask', book.asks),
      updateId: book.updateId,
    };
  }

  get spreadEngine(): SpreadEngine {
    return this.spread;
  }
}
