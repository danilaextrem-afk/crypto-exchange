import type { Clock } from '../common/clock.ts';
import { Decimal } from '../common/decimal.ts';
import { AppError, ErrorCodes } from '../common/errors.ts';
import type { Logger } from '../common/logger.ts';
import type { OutboundHttp } from '../common/outbound-http.ts';
import type { MarketTicker24h, MarketTrade, MarketTrades } from '../contracts/api-types.ts';
import { CachedUpstream } from './cached-upstream.ts';

/**
 * 24h statistics and recent public trades from Bybit's PUBLIC endpoints (no key, read-only):
 *   GET /v5/market/tickers?category=spot&symbol=BTCUSDT
 *   GET /v5/market/recent-trade?category=spot&symbol=BTCUSDT&limit=30
 * These are exchange data WITHOUT the VeltriX spread. DEMO orders never appear here.
 */
export const TRADES_LIMIT = 30;
const TICKER_FRESH_MS = 5_000;
const TRADES_FRESH_MS = 2_000;
const MAX_STALE_MS = 5 * 60_000;

type Ticker = Omit<MarketTicker24h, 'source' | 'priceBasis' | 'fetchedAt' | 'stale'>;

function root(text: string): { list: Array<Record<string, unknown>>; symbol?: unknown } | string {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return 'response is not JSON';
  }
  const r = body as { retCode?: unknown; result?: { list?: unknown; symbol?: unknown } };
  if (r.retCode !== 0) return `retCode ${String(r.retCode)}`;
  if (!Array.isArray(r.result?.list)) return 'result.list missing';
  return { list: r.result.list as Array<Record<string, unknown>>, symbol: r.result.symbol };
}

const dec = (v: unknown): Decimal | null => (typeof v === 'string' ? Decimal.tryParse(v) : null);

export function parseTicker(text: string, symbol: string): Ticker | string {
  const parsed = root(text);
  if (typeof parsed === 'string') return parsed;
  const item = parsed.list.find((x) => x.symbol === symbol);
  if (item === undefined) return 'symbol not listed';
  const last = dec(item.lastPrice);
  const high = dec(item.highPrice24h);
  const low = dec(item.lowPrice24h);
  const volume = dec(item.volume24h);
  const turnover = dec(item.turnover24h);
  const pcnt = dec(item.price24hPcnt); // a fraction: "-0.0125" = -1.25 %
  if (last === null || high === null || low === null || volume === null || turnover === null || pcnt === null) return 'malformed field';
  if (!last.isPositive() || !low.isPositive() || high.lt(low) || volume.isNegative() || turnover.isNegative()) return 'inconsistent values';
  return {
    symbol,
    lastPrice: last.toString(),
    high24h: high.toString(),
    low24h: low.toString(),
    volume24h: volume.toString(),
    turnover24h: turnover.toString(),
    changePercent24h: pcnt.mul(Decimal.parse('100')).roundToScale(2, 'half-up').toString(),
  };
}

export function parseRecentTrades(text: string, symbol: string): MarketTrade[] | string {
  const parsed = root(text);
  if (typeof parsed === 'string') return parsed;
  const trades: MarketTrade[] = [];
  for (const item of parsed.list) {
    if (item.symbol !== undefined && item.symbol !== symbol) return 'symbol mismatch';
    const price = dec(item.price);
    const size = dec(item.size);
    const time = Number(item.time);
    const side = item.side === 'Buy' ? 'BUY' : item.side === 'Sell' ? 'SELL' : null;
    if (price === null || !price.isPositive() || size === null || !size.isPositive() || side === null || !Number.isSafeInteger(time) || typeof item.execId !== 'string') return 'malformed trade';
    trades.push({ id: item.execId.slice(0, 64), price: price.toString(), size: size.toString(), side, time });
  }
  trades.sort((a, b) => b.time - a.time);
  return trades.slice(0, TRADES_LIMIT);
}

export interface MarketStatsOptions {
  readonly http: OutboundHttp;
  readonly restUrl: string;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly source: 'bybit' | 'simulated';
}

export class MarketStatsService {
  private readonly options: MarketStatsOptions;
  private readonly tickers: CachedUpstream<Ticker>;
  private readonly trades: CachedUpstream<MarketTrade[]>;

  constructor(options: MarketStatsOptions) {
    this.options = options;
    this.tickers = new CachedUpstream({ clock: options.clock, maxStaleMs: MAX_STALE_MS });
    this.trades = new CachedUpstream({ clock: options.clock, maxStaleMs: MAX_STALE_MS });
  }

  async ticker(symbol: string): Promise<MarketTicker24h> {
    const r = await this.load('ticker', () =>
      this.tickers.get(symbol, TICKER_FRESH_MS, () => this.download(`/v5/market/tickers?category=spot&symbol=${encodeURIComponent(symbol)}`, (t) => parseTicker(t, symbol)), this.warn('ticker', symbol)),
    );
    return { ...r.value, source: this.options.source, priceBasis: 'exchange', fetchedAt: r.fetchedAt, stale: r.stale };
  }

  /** Last cached 24h statistics, no request; null if never loaded. */
  peekTicker(symbol: string): (Ticker & { fetchedAt: number }) | null {
    const hit = this.tickers.peek(symbol);
    return hit === null ? null : { ...hit.value, fetchedAt: hit.fetchedAt };
  }

  async recentTrades(symbol: string): Promise<MarketTrades> {
    const r = await this.load('trades', () =>
      this.trades.get(symbol, TRADES_FRESH_MS, () => this.download(`/v5/market/recent-trade?category=spot&symbol=${encodeURIComponent(symbol)}&limit=${TRADES_LIMIT}`, (t) => parseRecentTrades(t, symbol)), this.warn('trades', symbol)),
    );
    return { symbol, trades: r.value, source: this.options.source, priceBasis: 'exchange', fetchedAt: r.fetchedAt, stale: r.stale };
  }

  private async load<T>(what: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch {
      throw new AppError(ErrorCodes.MARKET_DATA_UNAVAILABLE, what === 'ticker' ? 'Статистика за 24 часа сейчас недоступна.' : 'Лента сделок сейчас недоступна.', 503);
    }
  }

  private warn(what: string, symbol: string): (error: unknown) => void {
    return (error) => this.options.logger.warn(`${what} unavailable`, { symbol, reason: error instanceof Error ? error.message : 'request failed' });
  }

  private async download<T>(path: string, parse: (text: string) => T | string): Promise<T> {
    const response = await this.options.http.request('GET', `${this.options.restUrl}${path}`, { headers: { accept: 'application/json' } });
    if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
    const parsed = parse(response.text);
    if (typeof parsed === 'string') throw new Error(parsed);
    return parsed;
  }
}
