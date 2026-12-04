/**
 * Phase 12 — several independent price sources next to the execution feed.
 *
 *   execution feed (Bybit order book over WebSocket)  ─┐
 *   reference venues (public best bid/ask over HTTPS)  ├─► one comparison per pair
 *                                                      ┘
 * For every (venue, pair) the aggregator keeps: the last top of book, when it came, how long the
 * request took (smoothed), how many requests in a row failed and when to try again. A venue that
 * fails is retried with a growing, jittered pause and comes back by itself; a venue that does not list
 * the pair is marked so and asked rarely. Nothing here can place an order anywhere.
 *
 * Quality control: the middle of the reference venues (median of their mid prices) is compared with
 * the execution price. A larger difference than LIQUIDITY_MAX_DEVIATION_PERCENT is reported, and —
 * only when LIQUIDITY_GUARD=block — new DEMO orders on that pair are refused until it is back.
 */
import type { Clock } from '../common/clock.ts';
import { Decimal } from '../common/decimal.ts';
import type { Logger } from '../common/logger.ts';
import type { OutboundHttp } from '../common/outbound-http.ts';
import { Signal } from '../common/signal.ts';
import type { LiquidityConfig, PairConfig } from '../config/config.ts';
import type { LiquidityQuality, LiquiditySourceStatus, LiquiditySourceView, LiquidityView } from '../contracts/api-types.ts';
import type { MarketDataSource } from '../market-data/market-data-service.ts';
import { VENUES } from './venues.ts';
import type { Venue, VenueTop } from './venues.ts';

const TWO = Decimal.fromInt(2);
const HUNDRED = Decimal.fromInt(100);
/** A venue without the pair is asked again this rarely (it may list the pair later). */
const UNSUPPORTED_RECHECK_MS = 10 * 60_000;
const LATENCY_SMOOTHING = 0.3;

interface SourceState {
  readonly venue: Venue;
  readonly symbol: string;
  readonly venueSymbol: string;
  readonly url: string;
  inFlight: boolean;
  nextAt: number;
  failures: number;
  attempts: number;
  successes: number;
  top: VenueTop | null;
  receivedAt: number | null;
  latencyMs: number | null;
  lastError: string | null;
  unsupported: boolean;
}

export interface LiquidityPair {
  readonly config: PairConfig;
  readonly market: MarketDataSource;
}

export interface LiquidityOptions {
  readonly config: LiquidityConfig;
  readonly pairs: readonly LiquidityPair[];
  readonly http: OutboundHttp;
  readonly clock: Clock;
  readonly logger: Logger;
  /** The execution source as the user knows it («Bybit», «Имитация Bybit»). */
  readonly executionName: string;
}

export interface QualityChange {
  readonly symbol: string;
  readonly from: LiquidityQuality;
  readonly to: LiquidityQuality;
  readonly deviationPercent: string | null;
}

const mid = (bid: Decimal, ask: Decimal): Decimal => bid.add(ask).div(TWO, 12, 'half-up');

function median(values: Decimal[]): Decimal | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a.cmp(b));
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle] as Decimal;
  return sorted.length % 2 === 1 ? upper : mid(sorted[middle - 1] as Decimal, upper);
}

/** (value − base) / base × 100, four decimals. */
function percentFrom(value: Decimal, base: Decimal): Decimal {
  return value.sub(base).mul(HUNDRED).div(base, 4, 'half-up');
}

export class LiquidityAggregator {
  /** Fires when the quality of a pair changes (ok ↔ deviation ↔ insufficient). */
  readonly onQuality = new Signal<QualityChange>();
  private readonly options: LiquidityOptions;
  private readonly states: SourceState[] = [];
  private readonly bySymbol = new Map<string, LiquidityPair>();
  private readonly quality = new Map<string, LiquidityQuality>();
  private timer: unknown = null;

  constructor(options: LiquidityOptions) {
    this.options = options;
    const { config, pairs, clock } = options;
    for (const pair of pairs) {
      this.bySymbol.set(pair.config.symbol, pair);
      for (const id of config.sources) {
        const venue = VENUES[id];
        const venueSymbol = venue.symbol(pair.config.baseAsset, pair.config.quoteAsset);
        this.states.push({
          venue,
          symbol: pair.config.symbol,
          venueSymbol,
          url: venue.url(config.baseUrls[id], venueSymbol),
          inFlight: false,
          nextAt: clock.now(),
          failures: 0,
          attempts: 0,
          successes: 0,
          top: null,
          receivedAt: null,
          latencyMs: null,
          lastError: null,
          unsupported: false,
        });
      }
    }
  }

  get enabled(): boolean {
    return this.states.length > 0;
  }

  start(): void {
    if (this.timer !== null || !this.enabled) return;
    const { clock, config } = this.options;
    void this.pollDue();
    this.timer = clock.setInterval(() => void this.pollDue(), Math.min(1_000, config.pollMs));
  }

  stop(): void {
    if (this.timer !== null) this.options.clock.clearInterval(this.timer);
    this.timer = null;
  }

  /** Asks every source whose time has come; resolves when those requests are finished. */
  async pollDue(): Promise<void> {
    const now = this.options.clock.now();
    const due = this.states.filter((s) => !s.inFlight && s.nextAt <= now);
    await Promise.all(due.map((s) => this.poll(s)));
    for (const symbol of this.bySymbol.keys()) this.trackQuality(symbol);
  }

  private async poll(state: SourceState): Promise<void> {
    const { clock, http, config, logger } = this.options;
    state.inFlight = true;
    state.attempts += 1;
    const started = clock.now();
    let failure: string | null = null;
    let unsupported = false;
    try {
      const response = await http.request('GET', state.url, { headers: { accept: 'application/json' }, timeoutMs: config.timeoutMs });
      const answer = state.venue.parse(response.status, response.text);
      if (answer.ok) {
        const now = clock.now();
        const took = Math.max(0, now - started);
        if (state.failures > 0) logger.info('Price source is back', { venue: state.venue.id, symbol: state.symbol, after: state.failures });
        state.top = answer.top;
        state.receivedAt = now;
        state.latencyMs = state.latencyMs === null ? took : Math.round(state.latencyMs * (1 - LATENCY_SMOOTHING) + took * LATENCY_SMOOTHING);
        state.failures = 0;
        state.successes += 1;
        state.lastError = null;
        state.unsupported = false;
        state.nextAt = now + config.pollMs * (0.9 + 0.2 * clock.random());
      } else {
        failure = answer.reason;
        unsupported = answer.unsupported;
      }
    } catch (error) {
      failure = error instanceof Error ? error.message : 'request failed';
    } finally {
      state.inFlight = false;
    }
    if (failure === null) return;
    const now = clock.now();
    state.failures += 1;
    state.lastError = failure.slice(0, 160);
    state.unsupported = unsupported;
    // Equal jitter: half of the pause is fixed, half is random, so sources do not retry in step.
    const pause = Math.min(config.maxBackoffMs, config.pollMs * 2 ** Math.min(state.failures, 8));
    state.nextAt = now + (unsupported ? UNSUPPORTED_RECHECK_MS : pause * (0.5 + 0.5 * clock.random()));
    if (state.failures === 1 || state.failures === 3) logger.warn('Price source failed', { venue: state.venue.id, symbol: state.symbol, failures: state.failures, reason: state.lastError, unsupported });
  }

  private statusOf(state: SourceState, now: number): LiquiditySourceStatus {
    if (state.unsupported) return 'unsupported';
    if (state.top === null || state.receivedAt === null) return state.failures > 0 ? 'down' : 'connecting';
    if (now - state.receivedAt <= this.options.config.staleAfterMs) return 'live';
    return state.failures >= 3 ? 'down' : 'stale';
  }

  private executionRow(pair: LiquidityPair, now: number): { row: LiquiditySourceView; mid: Decimal | null } {
    const state = pair.market.getState();
    const book = pair.market.getTopOfBook();
    const status: LiquiditySourceStatus = state.status === 'live' ? 'live' : state.status === 'stale' ? 'stale' : state.status === 'disconnected' ? 'down' : 'connecting';
    const middle = book === null ? null : mid(book.bid.price, book.ask.price);
    const lag = book === null ? null : book.receivedAt - book.exchangeTs;
    return {
      mid: status === 'live' ? middle : null,
      row: {
        id: 'execution',
        name: this.options.executionName,
        role: 'execution',
        venueSymbol: pair.config.symbol,
        status,
        bid: book?.bid.price.toString() ?? null,
        ask: book?.ask.price.toString() ?? null,
        mid: middle?.toString() ?? null,
        deviationPercent: null,
        ageMs: book === null ? null : Math.max(0, now - book.receivedAt),
        latencyMs: lag !== null && lag >= 0 && lag < 60_000 ? lag : null,
        failures: state.reconnects,
        lastError: null,
      },
    };
  }

  /** The comparison of one pair, or null for an unknown pair. */
  view(symbol: string): LiquidityView | null {
    const pair = this.bySymbol.get(symbol);
    if (pair === undefined) return null;
    const { config, clock } = this.options;
    const now = clock.now();
    const execution = this.executionRow(pair, now);
    const liveMids: Decimal[] = [];
    const references: LiquiditySourceView[] = this.states
      .filter((s) => s.symbol === symbol)
      .map((s) => {
        const status = this.statusOf(s, now);
        const middle = s.top === null ? null : mid(s.top.bid, s.top.ask);
        if (status === 'live' && middle !== null) liveMids.push(middle);
        return {
          id: s.venue.id,
          name: s.venue.name,
          role: 'reference' as const,
          venueSymbol: s.venueSymbol,
          status,
          bid: s.top?.bid.toString() ?? null,
          ask: s.top?.ask.toString() ?? null,
          mid: middle?.toString() ?? null,
          deviationPercent: middle !== null && execution.mid !== null && status === 'live' ? percentFrom(middle, execution.mid).toString() : null,
          ageMs: s.receivedAt === null ? null : Math.max(0, now - s.receivedAt),
          latencyMs: s.latencyMs,
          failures: s.failures,
          lastError: s.lastError,
        };
      });
    const consensus = median(liveMids);
    // One venue alone is not a consensus: it could be the wrong one.
    // Two venues that disagree with each other by more than the limit are not a consensus either: there
    // is no telling which of them is wrong (three or more — the median leaves the odd one out).
    const split = liveMids.length === 2 && consensus !== null && percentFrom(liveMids[0] as Decimal, liveMids[1] as Decimal).abs().gt(config.maxDeviationPercent);
    const comparable = consensus !== null && liveMids.length >= config.minSources && execution.mid !== null && !split;
    const deviation = comparable ? percentFrom(execution.mid as Decimal, consensus as Decimal) : null;
    const quality: LiquidityQuality = deviation === null ? 'insufficient' : deviation.abs().gt(config.maxDeviationPercent) ? 'deviation' : 'ok';
    return {
      symbol,
      baseAsset: pair.config.baseAsset,
      quoteAsset: pair.config.quoteAsset,
      sources: [execution.row, ...references],
      consensus: { mid: consensus?.toString() ?? null, sources: liveMids.length },
      executionDeviationPercent: deviation?.toString() ?? null,
      quality,
      maxDeviationPercent: config.maxDeviationPercent.toString(),
      guard: config.guard,
      updatedAt: now,
    };
  }

  views(): LiquidityView[] {
    return [...this.bySymbol.keys()].map((s) => this.view(s)).filter((v): v is LiquidityView => v !== null);
  }

  /** Why a new order on this pair must wait, or null. Only LIQUIDITY_GUARD=block ever refuses. */
  blockReason(symbol: string): string | null {
    if (this.options.config.guard !== 'block') return null;
    const v = this.view(symbol);
    if (v === null || v.quality !== 'deviation') return null;
    return `Цена ${v.baseAsset}/${v.quoteAsset} расходится с другими биржами на ${v.executionDeviationPercent}% (допустимо ${v.maxDeviationPercent}%). Заявки по паре приостановлены до восстановления.`;
  }

  private trackQuality(symbol: string): void {
    const v = this.view(symbol);
    if (v === null) return;
    const from = this.quality.get(symbol) ?? 'insufficient';
    if (from === v.quality) return;
    this.quality.set(symbol, v.quality);
    const change: QualityChange = { symbol, from, to: v.quality, deviationPercent: v.executionDeviationPercent };
    if (v.quality === 'deviation') this.options.logger.warn('Execution price deviates from the reference venues', { ...change });
    else this.options.logger.info('Price quality changed', { ...change });
    this.onQuality.emit(change);
  }

  /** Counters for operators and tests. */
  stats(): Array<{ venue: string; symbol: string; attempts: number; successes: number; failures: number; nextInMs: number }> {
    const now = this.options.clock.now();
    return this.states.map((s) => ({ venue: s.venue.id, symbol: s.symbol, attempts: s.attempts, successes: s.successes, failures: s.failures, nextInMs: Math.max(0, Math.round(s.nextAt - now)) }));
  }
}
