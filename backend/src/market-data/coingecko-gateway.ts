import type { Clock } from '../common/clock.ts';
import { AppError, ErrorCodes } from '../common/errors.ts';
import type { Logger } from '../common/logger.ts';
import { OutboundError } from '../common/outbound-http.ts';
import type { OutboundHttp } from '../common/outbound-http.ts';
import { RateLimiter } from '../common/rate-limiter.ts';
import type { CoinGeckoConfig } from '../config/config.ts';

/**
 * Server-side gateway to CoinGecko's PUBLIC market data API.
 *
 * Why it exists: the API key (if any) stays on the server, every app shares one cache instead of
 * each phone hitting CoinGecko's rate limit, and failures are handled in one place.
 *  - only the paths and query parameters the app uses are allowed (anything else: 400), so the
 *    gateway can not be used as an open proxy and the cache key space is bounded;
 *  - responses are cached per normalized URL with a TTL per path; identical concurrent requests
 *    share one upstream call;
 *  - upstream calls are rate-limited; when CoinGecko is down or the budget is spent, the last good
 *    response is served if it is not older than COINGECKO_STALE_MAX_MS, explicitly marked stale;
 *  - the body is CoinGecko's JSON, unchanged: the app's existing parsers keep working.
 * Nothing is ever invented: with no fresh or stale data the caller gets an error.
 */
type Check = (value: string) => boolean;

const re = (pattern: RegExp): Check => (value) => pattern.test(value);
const list = (item: RegExp, max: number): Check => (value) => {
  const parts = value.split(',');
  return parts.length >= 1 && parts.length <= max && parts.every((part) => item.test(part));
};
const intRange = (min: number, max: number): Check => (value) => /^\d{1,6}$/.test(value) && Number(value) >= min && Number(value) <= max;

const CURRENCY = /^[a-z]{2,5}$/;
const COIN_ID = /^[a-z0-9][a-z0-9-]{0,99}$/;
const BOOL = re(/^(true|false)$/);
const PRECISION = re(/^(full|\d|1[0-8])$/);

interface RouteSpec {
  readonly pattern: RegExp;
  readonly params: Readonly<Record<string, Check>>;
  readonly ttlMs: (params: URLSearchParams) => number;
}

const ROUTES: readonly RouteSpec[] = [
  {
    pattern: /^coins\/markets$/,
    params: {
      vs_currency: re(CURRENCY),
      ids: list(COIN_ID, 250),
      category: re(/^[a-z0-9][a-z0-9-]{0,99}$/),
      order: re(/^(market_cap_desc|market_cap_asc|volume_desc|volume_asc|id_asc|id_desc)$/),
      per_page: intRange(1, 250),
      page: intRange(1, 1000),
      sparkline: BOOL,
      price_change_percentage: list(/^(1h|24h|7d|14d|30d|200d|1y)$/, 7),
      precision: PRECISION,
    },
    ttlMs: () => 30_000,
  },
  {
    pattern: /^coins\/[a-z0-9][a-z0-9-]{0,99}\/market_chart$/,
    params: { vs_currency: re(CURRENCY), days: re(/^([1-9]\d{0,3}|max)$/), interval: re(/^daily$/), precision: PRECISION },
    ttlMs: (params) => {
      const days = params.get('days');
      if (days === '1') return 60_000;
      return days !== null && days !== 'max' && Number(days) <= 90 ? 5 * 60_000 : 30 * 60_000;
    },
  },
  { pattern: /^coins\/categories\/list$/, params: {}, ttlMs: () => 6 * 3_600_000 },
  {
    pattern: /^simple\/price$/,
    params: {
      ids: list(COIN_ID, 250),
      vs_currencies: list(CURRENCY, 10),
      include_market_cap: BOOL,
      include_24hr_vol: BOOL,
      include_24hr_change: BOOL,
      include_last_updated_at: BOOL,
      precision: PRECISION,
    },
    ttlMs: () => 20_000,
  },
  // \p{C} = control/format characters; the query is otherwise free text typed by the user.
  { pattern: /^search$/, params: { query: (value) => value.length >= 1 && value.length <= 64 && !/\p{C}/u.test(value) }, ttlMs: () => 10 * 60_000 },
  { pattern: /^global$/, params: {}, ttlMs: () => 60_000 },
];

/** Required parameters per path, so malformed requests never reach CoinGecko. */
const REQUIRED: ReadonlyArray<[RegExp, readonly string[]]> = [
  [/^coins\/markets$/, ['vs_currency']],
  [/^coins\/[^/]+\/market_chart$/, ['vs_currency', 'days']],
  [/^simple\/price$/, ['ids', 'vs_currencies']],
  [/^search$/, ['query']],
];

export type CacheState = 'hit' | 'miss' | 'stale';

export interface GatewayResult {
  readonly status: 200;
  /** CoinGecko's JSON text, unchanged. */
  readonly body: string;
  readonly cache: CacheState;
  /** When CoinGecko produced this response (our receive time). */
  readonly fetchedAt: number;
  readonly ageMs: number;
}

interface Entry {
  readonly body: string;
  readonly fetchedAt: number;
  readonly expiresAt: number;
}

export class CoinGeckoGateway {
  private readonly config: CoinGeckoConfig;
  private readonly http: OutboundHttp;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly cache = new Map<string, Entry>();
  private readonly inflight = new Map<string, Promise<Entry>>();
  private readonly budget: RateLimiter;
  private readonly stats = { upstreamCalls: 0, upstreamErrors: 0, servedStale: 0 };

  constructor(options: { config: CoinGeckoConfig; http: OutboundHttp; clock: Clock; logger: Logger }) {
    this.config = options.config;
    this.http = options.http;
    this.clock = options.clock;
    this.logger = options.logger;
    this.budget = new RateLimiter({
      capacity: Math.max(1, Math.min(10, this.config.upstreamPerMinute)),
      refillPerSec: this.config.upstreamPerMinute / 60,
      maxKeys: 4,
      now: () => this.clock.now(),
    });
  }

  get counters(): Readonly<{ upstreamCalls: number; upstreamErrors: number; servedStale: number; cachedEntries: number }> {
    return { ...this.stats, cachedEntries: this.cache.size };
  }

  /**
   * Validates and normalizes `path` (without leading slash, e.g. "coins/markets") and its query.
   * Returns the cache key (= upstream path + sorted query) or throws 400.
   */
  normalize(path: string, query: URLSearchParams): { key: string; ttlMs: number } {
    const route = ROUTES.find((candidate) => candidate.pattern.test(path));
    if (route === undefined) throw new AppError(ErrorCodes.NOT_FOUND, 'This market data path is not available through VeltriX', 404);
    const entries: Array<[string, string]> = [];
    const seen = new Set<string>();
    for (const [name, value] of query) {
      const check = route.params[name];
      if (check === undefined) throw new AppError(ErrorCodes.INVALID_REQUEST, `Unsupported query parameter: ${name.slice(0, 40)}`, 400);
      if (seen.has(name)) throw new AppError(ErrorCodes.INVALID_REQUEST, `Duplicate query parameter: ${name}`, 400);
      if (!check(value)) throw new AppError(ErrorCodes.INVALID_REQUEST, `Invalid value for ${name}`, 400);
      seen.add(name);
      entries.push([name, value]);
    }
    for (const [pattern, required] of REQUIRED) {
      if (!pattern.test(path)) continue;
      const missing = required.filter((name) => !seen.has(name));
      if (missing.length > 0) throw new AppError(ErrorCodes.INVALID_REQUEST, `Missing query parameter: ${missing.join(', ')}`, 400);
    }
    entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const search = new URLSearchParams(entries).toString();
    const params = new URLSearchParams(entries);
    return { key: search === '' ? path : `${path}?${search}`, ttlMs: route.ttlMs(params) };
  }

  async get(path: string, query: URLSearchParams): Promise<GatewayResult> {
    const { key, ttlMs } = this.normalize(path, query);
    const now = this.clock.now();
    const cached = this.cache.get(key);
    if (cached !== undefined && cached.expiresAt > now) {
      this.touch(key, cached);
      return { status: 200, body: cached.body, cache: 'hit', fetchedAt: cached.fetchedAt, ageMs: now - cached.fetchedAt };
    }
    try {
      const entry = await this.fetchShared(key, ttlMs);
      return { status: 200, body: entry.body, cache: 'miss', fetchedAt: entry.fetchedAt, ageMs: this.clock.now() - entry.fetchedAt };
    } catch (error) {
      const at = this.clock.now();
      const stale = this.cache.get(key);
      const notFound = error instanceof AppError && error.code === ErrorCodes.NOT_FOUND;
      if (!notFound && stale !== undefined && at - stale.fetchedAt <= this.config.staleMaxMs) {
        this.stats.servedStale += 1;
        return { status: 200, body: stale.body, cache: 'stale', fetchedAt: stale.fetchedAt, ageMs: at - stale.fetchedAt };
      }
      throw error;
    }
  }

  /** Parsed JSON for server-side consumers (price alerts). Same cache and limits as the app. */
  async getJson(path: string, query: URLSearchParams): Promise<{ data: unknown; result: GatewayResult }> {
    const result = await this.get(path, query);
    return { data: JSON.parse(result.body) as unknown, result };
  }

  private fetchShared(key: string, ttlMs: number): Promise<Entry> {
    const running = this.inflight.get(key);
    if (running !== undefined) return running;
    const promise = this.fetchUpstream(key, ttlMs).finally(() => this.inflight.delete(key));
    this.inflight.set(key, promise);
    return promise;
  }

  private async fetchUpstream(key: string, ttlMs: number): Promise<Entry> {
    const decision = this.budget.take('upstream');
    if (!decision.allowed) {
      throw new AppError(ErrorCodes.UPSTREAM_UNAVAILABLE, 'Market data provider budget is used up for now, retry shortly', 503, {
        provider: 'coingecko',
        reason: 'RATE_LIMITED',
        retryAfterMs: decision.retryAfterMs,
      });
    }
    const headers: Record<string, string> = { accept: 'application/json' };
    if (this.config.apiKey !== undefined) headers[this.config.plan === 'pro' ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key'] = this.config.apiKey;
    this.stats.upstreamCalls += 1;
    let status: number;
    let text: string;
    try {
      const response = await this.http.request('GET', `${this.config.baseUrl}/${key}`, { headers, timeoutMs: this.config.timeoutMs });
      status = response.status;
      text = response.text;
    } catch (error) {
      this.stats.upstreamErrors += 1;
      const reason = error instanceof OutboundError ? error.kind.toUpperCase() : 'NETWORK';
      this.logger.warn('CoinGecko request failed', { path: key.split('?')[0], reason });
      throw new AppError(ErrorCodes.UPSTREAM_UNAVAILABLE, 'Market data provider is not reachable right now', 503, { provider: 'coingecko', reason });
    }
    if (status === 404) throw new AppError(ErrorCodes.NOT_FOUND, 'Not found at the market data provider', 404, { provider: 'coingecko' });
    if (status !== 200) {
      this.stats.upstreamErrors += 1;
      this.logger.warn('CoinGecko answered with an error', { path: key.split('?')[0], status });
      throw new AppError(ErrorCodes.UPSTREAM_UNAVAILABLE, 'Market data provider returned an error', 503, {
        provider: 'coingecko',
        reason: status === 429 ? 'RATE_LIMITED' : `HTTP_${status}`,
      });
    }
    try {
      JSON.parse(text);
    } catch {
      this.stats.upstreamErrors += 1;
      throw new AppError(ErrorCodes.UPSTREAM_UNAVAILABLE, 'Market data provider returned an invalid response', 503, { provider: 'coingecko', reason: 'INVALID_JSON' });
    }
    const now = this.clock.now();
    const entry: Entry = { body: text, fetchedAt: now, expiresAt: now + ttlMs };
    this.touch(key, entry);
    return entry;
  }

  /** Map insertion order = LRU order. */
  private touch(key: string, entry: Entry): void {
    this.cache.delete(key);
    this.cache.set(key, entry);
    while (this.cache.size > this.config.cacheMaxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }
}
