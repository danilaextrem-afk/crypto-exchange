import type { Clock } from '../common/clock.ts';
import type { Logger } from '../common/logger.ts';
import type { OutboundHttp } from '../common/outbound-http.ts';
import { Signal } from '../common/signal.ts';
import type { AppConfig, PairConfig, PairRules } from '../config/config.ts';
import { QuoteService } from '../spread-engine/quote-service.ts';
import type { ExecutionContext, QuoteFailure } from '../spread-engine/quote-service.ts';
import { SpreadEngine } from '../spread-engine/spread-engine.ts';
import type { WebSocketFactory } from './bybit-feed.ts';
import { fetchInstrumentRules } from './instruments.ts';
import { MarketDataService } from './market-data-service.ts';
import type { MarketStatus } from './market-data-service.ts';

export type RulesSource = 'exchange' | 'config';

/**
 * One tradable pair: its own Bybit order book stream, spread engine and quote service. The trading
 * rules (tick size, quantity step, minimum) start from the configured fallback and are replaced by
 * the exchange's public instrument rules as soon as they are loaded.
 */
export class PairRuntime {
  readonly config: PairConfig;
  readonly market: MarketDataService;
  private readonly app: AppConfig;
  private readonly clock: Clock;
  private currentRules: PairRules;
  private currentSource: RulesSource = 'config';
  private currentSpread: SpreadEngine;
  private currentQuotes: QuoteService;

  constructor(pair: PairConfig, app: AppConfig, clock: Clock, logger: Logger, wsFactory: WebSocketFactory | undefined) {
    this.config = pair;
    this.app = app;
    this.clock = clock;
    this.market = new MarketDataService({
      config: { ...app.market, symbol: pair.symbol, baseAsset: pair.baseAsset, quoteAsset: pair.quoteAsset },
      clock,
      logger: logger.child({ symbol: pair.symbol }),
      ...(wsFactory ? { wsFactory } : {}),
    });
    this.currentRules = app.markets.fallbackRules;
    this.currentSpread = this.buildSpread();
    this.currentQuotes = new QuoteService(this.market, this.currentSpread, clock, app.market.depth);
  }

  get symbol(): string {
    return this.config.symbol;
  }

  get rules(): PairRules {
    return this.currentRules;
  }

  get rulesSource(): RulesSource {
    return this.currentSource;
  }

  get spread(): SpreadEngine {
    return this.currentSpread;
  }

  get quotes(): QuoteService {
    return this.currentQuotes;
  }

  /** ExecutionSource for the demo engine. */
  getExecutionContext(): ExecutionContext | QuoteFailure {
    return this.currentQuotes.getExecutionContext();
  }

  applyRules(rules: PairRules, source: RulesSource): void {
    this.currentRules = rules;
    this.currentSource = source;
    this.currentSpread = this.buildSpread();
    this.currentQuotes = new QuoteService(this.market, this.currentSpread, this.clock, this.app.market.depth);
  }

  private buildSpread(): SpreadEngine {
    return new SpreadEngine({ ...this.app.spread, tickSize: this.currentRules.tickSize, maxAgeMs: this.app.market.staleAfterMs });
  }
}

export interface MarketHubOptions {
  readonly config: AppConfig;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly http: OutboundHttp;
  readonly wsFactory?: WebSocketFactory;
}

export class MarketHub {
  /** Fires with the symbol whose book changed. */
  readonly onUpdate = new Signal<string>();
  readonly onStatus = new Signal<{ symbol: string; status: MarketStatus }>();
  readonly pairs: readonly PairRuntime[];
  private readonly bySymbol: Map<string, PairRuntime>;
  private readonly options: MarketHubOptions;
  private readonly unsubscribers: Array<() => void> = [];
  private refreshTimer: unknown = null;
  private running = false;

  constructor(options: MarketHubOptions) {
    this.options = options;
    const { config, clock, logger, wsFactory } = options;
    this.pairs = config.markets.pairs.map((pair) => new PairRuntime(pair, config, clock, logger.child({ component: 'market-data' }), wsFactory));
    this.bySymbol = new Map(this.pairs.map((p) => [p.symbol, p]));
  }

  get defaultPair(): PairRuntime {
    const first = this.pairs[0];
    if (first === undefined) throw new Error('No market pairs configured');
    return first;
  }

  get(symbol: string): PairRuntime | undefined {
    return this.bySymbol.get(symbol);
  }

  symbols(): string[] {
    return this.pairs.map((p) => p.symbol);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    for (const pair of this.pairs) {
      this.unsubscribers.push(
        pair.market.onUpdate.subscribe(() => this.onUpdate.emit(pair.symbol)),
        pair.market.onStatus.subscribe((status) => this.onStatus.emit({ symbol: pair.symbol, status })),
      );
      pair.market.start();
    }
    const { config, clock } = this.options;
    if (config.markets.fetchInstruments) {
      void this.refreshInstruments();
      this.refreshTimer = clock.setInterval(() => void this.refreshInstruments(), config.markets.instrumentsRefreshMs);
    }
  }

  stop(): void {
    this.running = false;
    if (this.refreshTimer !== null) this.options.clock.clearInterval(this.refreshTimer);
    this.refreshTimer = null;
    for (const off of this.unsubscribers.splice(0)) off();
    for (const pair of this.pairs) pair.market.stop();
  }

  /** Loads the exchange's public rules for every pair; keeps the fallback where that fails. */
  async refreshInstruments(): Promise<void> {
    const { config, http, logger } = this.options;
    await Promise.all(
      this.pairs.map(async (pair) => {
        const result = await fetchInstrumentRules(http, config.markets.restUrl, pair.config);
        if (!this.running) return;
        if (typeof result === 'string') {
          logger.warn('Instrument rules not loaded; using configured fallback', { symbol: pair.symbol, reason: result });
          return;
        }
        pair.applyRules(result, 'exchange');
        logger.info('Instrument rules loaded from exchange', { symbol: pair.symbol, tickSize: result.tickSize.toString(), qtyStep: result.qtyStep.toString() });
      }),
    );
  }
}
