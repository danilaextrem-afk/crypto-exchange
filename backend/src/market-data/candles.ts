import type { Clock } from '../common/clock.ts';
import { Decimal } from '../common/decimal.ts';
import { AppError, ErrorCodes } from '../common/errors.ts';
import type { Logger } from '../common/logger.ts';
import type { OutboundHttp } from '../common/outbound-http.ts';
import { CachedUpstream } from './cached-upstream.ts';
import type { CandleInterval, MarketCandle, MarketCandles } from '../contracts/api-types.ts';

/**
 * Candles from Bybit's PUBLIC endpoint (no API key, read-only):
 *   GET /v5/market/kline?category=spot&symbol=BTCUSDT&interval=60&limit=120
 * Prices are the exchange's raw trade prices WITHOUT the VeltriX spread; the app labels them so.
 */
export const CANDLE_INTERVALS: readonly CandleInterval[] = ['1m', '5m', '15m', '1h', '4h', '1d', '1w'];

const BYBIT_INTERVAL: Record<CandleInterval, string> = { '1m': '1', '5m': '5', '15m': '15', '1h': '60', '4h': '240', '1d': 'D', '1w': 'W' };
const INTERVAL_MS: Record<CandleInterval, number> = { '1m': 60_000, '5m': 300_000, '15m': 900_000, '1h': 3_600_000, '4h': 14_400_000, '1d': 86_400_000, '1w': 604_800_000 };
/** A fresh candle set is reused this long; the last (open) candle changes, so not longer. */
const CACHE_MS: Record<CandleInterval, number> = { '1m': 5_000, '5m': 10_000, '15m': 15_000, '1h': 30_000, '4h': 60_000, '1d': 120_000, '1w': 300_000 };
/** After a failure an older copy is still shown (marked stale) for at most this long. */
const MAX_STALE_MS = 30 * 60_000;
/** Enough history to scroll back on a phone (Bybit allows up to 1000). */
export const CANDLE_LIMIT = 200;

export function intervalMs(interval: CandleInterval): number {
  return INTERVAL_MS[interval];
}

/** Returns candles oldest → newest, or a human-readable reason why the response can not be used. */
export function parseKline(text: string, symbol: string, interval: CandleInterval): MarketCandle[] | string {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return 'response is not JSON';
  }
  const root = body as { retCode?: unknown; result?: { symbol?: unknown; list?: unknown } };
  if (root.retCode !== 0) return `retCode ${String(root.retCode)}`;
  if (root.result?.symbol !== undefined && root.result.symbol !== symbol) return 'symbol mismatch';
  const list = root.result?.list;
  if (!Array.isArray(list)) return 'result.list missing';
  const step = INTERVAL_MS[interval];
  const candles: MarketCandle[] = [];
  for (const row of list as unknown[]) {
    if (!Array.isArray(row) || row.length < 6) return 'malformed row';
    const [start, open, high, low, close, volume] = row as unknown[];
    const openTime = Number(start);
    if (!Number.isSafeInteger(openTime) || openTime <= 0) return 'malformed start time';
    const values = [open, high, low, close, volume].map((v) => (typeof v === 'string' ? Decimal.tryParse(v) : null));
    if (values.some((v) => v === null || v.isNegative())) return 'malformed price';
    const [o, h, l, c] = values as Decimal[];
    if (!o!.isPositive() || !l!.isPositive()) return 'non-positive price';
    if (h!.cmp(l!) < 0 || h!.cmp(o!) < 0 || h!.cmp(c!) < 0 || l!.cmp(o!) > 0 || l!.cmp(c!) > 0) return 'high/low inconsistent';
    candles.push({ openTime, open: open as string, high: high as string, low: low as string, close: close as string, volume: volume as string });
  }
  candles.sort((a, b) => a.openTime - b.openTime);
  for (let i = 1; i < candles.length; i++) {
    const gap = candles[i]!.openTime - candles[i - 1]!.openTime;
    if (gap <= 0) return 'duplicate start time';
    // Daily candles are aligned to UTC days; others must sit on the interval grid.
    if (interval !== '1d' && interval !== '1w' && gap % step !== 0) return 'start times off the interval grid';
  }
  return candles;
}

export interface CandleServiceOptions {
  readonly http: OutboundHttp;
  readonly restUrl: string;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly source: 'bybit' | 'simulated';
}

export class CandleService {
  private readonly options: CandleServiceOptions;
  private readonly cache: CachedUpstream<MarketCandle[]>;

  constructor(options: CandleServiceOptions) {
    this.options = options;
    this.cache = new CachedUpstream({ clock: options.clock, maxStaleMs: MAX_STALE_MS });
  }

  async get(symbol: string, interval: CandleInterval): Promise<MarketCandles> {
    try {
      const result = await this.cache.get(`${symbol}:${interval}`, CACHE_MS[interval], () => this.download(symbol, interval), (error) => {
        this.options.logger.warn('candles unavailable', { symbol, interval, reason: error instanceof Error ? error.message : 'request failed' });
      });
      return { symbol, interval, source: this.options.source, priceBasis: 'exchange', candles: result.value, fetchedAt: result.fetchedAt, stale: result.stale };
    } catch {
      throw new AppError(ErrorCodes.MARKET_DATA_UNAVAILABLE, 'Свечи сейчас недоступны. Повторите позже.', 503, { symbol, interval });
    }
  }

  /** The candles already held for this pair and interval, without any request (null if none). */
  peek(symbol: string, interval: CandleInterval): { candles: MarketCandle[]; fetchedAt: number } | null {
    const entry = this.cache.peek(`${symbol}:${interval}`);
    return entry === null ? null : { candles: entry.value, fetchedAt: entry.fetchedAt };
  }

  private async download(symbol: string, interval: CandleInterval): Promise<MarketCandle[]> {
    const url = `${this.options.restUrl}/v5/market/kline?category=spot&symbol=${encodeURIComponent(symbol)}&interval=${BYBIT_INTERVAL[interval]}&limit=${CANDLE_LIMIT}`;
    const response = await this.options.http.request('GET', url, { headers: { accept: 'application/json' } });
    if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
    const parsed = parseKline(response.text, symbol, interval);
    if (typeof parsed === 'string') throw new Error(parsed);
    return parsed;
  }
}
