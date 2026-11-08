import { BRIDGE_COIN_ID, FIAT_CODES } from '../constants/currencies';
import { ConverterError, isConverterError } from '../types/converter';
import type { CoinQuote, ConversionRate, CryptoCurrency, Currency, FiatCode, RateRoute } from '../types/converter';
import { currencyKey } from '../utils/currency';
import type { Decimal } from '../utils/decimal';
import { DECIMAL_ONE, div, fromNumber, isPositive, mul } from '../utils/decimal';
import { MARKET_DATA_BASE_URL } from '../../../api/config';
import { marketFetch } from '../../../api/marketData';

// ─────────────────────────────────────────────────────────────────────────────
// Конфигурация
// ─────────────────────────────────────────────────────────────────────────────

export interface ConverterApiConfig {
  /** Публичный/Demo API: https://api.coingecko.com/api/v3. Pro: https://pro-api.coingecko.com/api/v3 */
  baseUrl: string;
  /** Необязательный API-ключ CoinGecko (Demo или Pro). */
  apiKey?: string;
  /** Имя заголовка ключа. По умолчанию: x-cg-demo-api-key, а для pro-api — x-cg-pro-api-key. */
  apiKeyHeader?: string;
  /** Таймаут одного запроса, мс. */
  timeoutMs: number;
  /** Сколько секунд котировка из памяти считается свежей (только в памяти, на диск не пишется). */
  priceCacheTtlMs: number;
  /** Сколько каталог монет (без цен) живёт в памяти. */
  catalogCacheTtlMs: number;
  /** Пауза после 429, если сервер не прислал Retry-After. */
  defaultRateLimitBackoffSec: number;
}

const DEFAULT_CONFIG: ConverterApiConfig = {
  baseUrl: MARKET_DATA_BASE_URL, // VeltriX backend gateway: no API key in the app
  apiKey: undefined,
  apiKeyHeader: undefined,
  timeoutMs: 12_000,
  priceCacheTtlMs: 30_000,
  catalogCacheTtlMs: 10 * 60_000,
  defaultRateLimitBackoffSec: 20,
};

let config: ConverterApiConfig = { ...DEFAULT_CONFIG };

/** Переопределяет настройки API (вызывается один раз при старте приложения, если нужно). */
export function configureConverterApi(partial: Partial<ConverterApiConfig>): void {
  config = { ...config, ...partial };
}

export function getConverterApiConfig(): Readonly<ConverterApiConfig> {
  return config;
}

// ─────────────────────────────────────────────────────────────────────────────
// Состояние в памяти
// ─────────────────────────────────────────────────────────────────────────────

const quoteCache = new Map<string, CoinQuote>();
let topCoinsCache: { coins: CryptoCurrency[]; loadedAt: number } | null = null;
let rateLimitedUntil = 0;

/** Сбрасывает кэши и паузу после 429. Нужна для тестов и для «жёсткого» обновления. */
export function resetConverterServiceState(): void {
  quoteCache.clear();
  topCoinsCache = null;
  rateLimitedUntil = 0;
}

// ─────────────────────────────────────────────────────────────────────────────
// HTTP
// ─────────────────────────────────────────────────────────────────────────────

type QueryValue = string | number | boolean | undefined;

function buildUrl(path: string, params: Record<string, QueryValue>): string {
  const query = Object.entries(params)
    .filter((entry): entry is [string, string | number | boolean] => entry[1] !== undefined)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
    .join('&');
  const base = config.baseUrl.replace(/\/+$/, '');
  return query ? `${base}${path}?${query}` : `${base}${path}`;
}

function buildHeaders(): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (config.apiKey) {
    const name =
      config.apiKeyHeader ??
      (config.baseUrl.includes('pro-api.coingecko.com') ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key');
    headers[name] = config.apiKey;
  }
  return headers;
}

function errorFromResponse(response: Response): ConverterError {
  const status = response.status;
  if (status === 429) {
    const header = parseInt(response.headers.get('retry-after') ?? '', 10);
    const seconds =
      Number.isFinite(header) && header > 0 ? Math.min(header, 300) : config.defaultRateLimitBackoffSec;
    rateLimitedUntil = Date.now() + seconds * 1000;
    return new ConverterError('rate_limited', 'CoinGecko rate limit (HTTP 429)', {
      retryAfterSec: seconds,
      status,
    });
  }
  if (status === 401 || status === 403) {
    return new ConverterError('auth', `CoinGecko access denied (HTTP ${status})`, { status });
  }
  return new ConverterError('server', `CoinGecko HTTP ${status}`, { status });
}

async function request<T>(
  path: string,
  params: Record<string, QueryValue>,
  signal?: AbortSignal,
): Promise<T> {
  const now = Date.now();
  if (now < rateLimitedUntil) {
    // Не бомбардируем API во время паузы после 429.
    throw new ConverterError('rate_limited', 'Waiting after HTTP 429', {
      retryAfterSec: Math.ceil((rateLimitedUntil - now) / 1000),
    });
  }
  if (signal?.aborted) throw new ConverterError('aborted', 'Request aborted');

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, config.timeoutMs);
  const forwardAbort = () => controller.abort();
  signal?.addEventListener('abort', forwardAbort);

  const classify = (fallback: ConverterError): ConverterError => {
    if (timedOut) return new ConverterError('timeout', 'CoinGecko request timed out');
    if (signal?.aborted) return new ConverterError('aborted', 'Request aborted');
    return fallback;
  };

  try {
    let response: Response;
    try {
      response = await marketFetch(buildUrl(path, params), {
        method: 'GET',
        headers: buildHeaders(),
        signal: controller.signal,
      });
    } catch {
      // В React Native сетевые сбои fetch выбрасывает как TypeError("Network request failed").
      throw classify(new ConverterError('offline', 'Network request failed'));
    }

    if (!response.ok) throw errorFromResponse(response);

    try {
      return (await response.json()) as T;
    } catch {
      throw classify(new ConverterError('bad_response', 'Invalid JSON in CoinGecko response'));
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', forwardAbort);
  }
}

export function toConverterError(error: unknown): ConverterError {
  if (isConverterError(error)) return error;
  return new ConverterError('server', error instanceof Error ? error.message : 'Unknown error');
}

// ─────────────────────────────────────────────────────────────────────────────
// Котировки (/simple/price — один запрос на все нужные монеты)
// ─────────────────────────────────────────────────────────────────────────────

function parseQuote(id: string, raw: unknown, fetchedAt: number): CoinQuote | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  const prices: Partial<Record<FiatCode, Decimal>> = {};
  for (const code of FIAT_CODES) {
    const value = obj[code.toLowerCase()];
    if (typeof value === 'number') {
      const decimal = fromNumber(value);
      if (decimal && isPositive(decimal)) prices[code] = decimal;
    }
  }
  const ts = obj.last_updated_at;
  const updatedAt = typeof ts === 'number' && ts > 0 ? ts * 1000 : null;
  return { id, prices, updatedAt, fetchedAt };
}

export interface FetchOptions {
  signal?: AbortSignal;
  /** Игнорировать кэш в памяти и запросить свежие данные. */
  force?: boolean;
}

/**
 * Возвращает котировки для списка CoinGecko ID в USD/EUR/GBP.
 * Недостающие/просроченные монеты запрашиваются ОДНИМ запросом.
 */
export async function fetchQuotes(
  ids: readonly string[],
  options: FetchOptions = {},
): Promise<Map<string, CoinQuote>> {
  const unique = Array.from(new Set(ids));
  const now = Date.now();
  const result = new Map<string, CoinQuote>();
  const missing: string[] = [];

  for (const id of unique) {
    const cached = quoteCache.get(id);
    if (!options.force && cached && now - cached.fetchedAt <= config.priceCacheTtlMs) {
      result.set(id, cached);
    } else {
      missing.push(id);
    }
  }

  if (missing.length > 0) {
    const data = await request<unknown>(
      '/simple/price',
      {
        ids: missing.join(','),
        vs_currencies: FIAT_CODES.map((code) => code.toLowerCase()).join(','),
        include_last_updated_at: true,
        precision: 'full',
      },
      options.signal,
    );
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      throw new ConverterError('bad_response', 'Unexpected /simple/price response');
    }
    const fetchedAt = Date.now();
    for (const id of missing) {
      const quote = parseQuote(id, (data as Record<string, unknown>)[id], fetchedAt);
      if (quote) {
        quoteCache.set(id, quote);
        result.set(id, quote);
      }
    }
  }
  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// Расчёт курса
// ─────────────────────────────────────────────────────────────────────────────

/** Какие монеты нужны для курса пары. Для двух разных обычных валют — BTC как мост. */
export function requiredCoinIds(from: Currency, to: Currency): string[] {
  const ids: string[] = [];
  if (from.kind === 'crypto') ids.push(from.id);
  if (to.kind === 'crypto') ids.push(to.id);
  if (ids.length === 0 && currencyKey(from) !== currencyKey(to)) ids.push(BRIDGE_COIN_ID);
  return Array.from(new Set(ids));
}

export interface RateComputation {
  rate: Decimal;
  route: RateRoute;
  updatedAt: number | null;
  fetchedAt: number;
}

function missingRate(label: string): ConverterError {
  return new ConverterError('missing_rate', `No price for ${label}`, { detail: label });
}

function quoteFor(quotes: ReadonlyMap<string, CoinQuote>, id: string, label: string): CoinQuote {
  const quote = quotes.get(id);
  if (!quote) throw missingRate(label);
  return quote;
}

function priceIn(quote: CoinQuote, code: FiatCode, label: string): Decimal {
  const price = quote.prices[code];
  if (!price || !isPositive(price)) throw missingRate(label);
  return price;
}

function oldestTimestamp(values: readonly (number | null)[]): number | null {
  let min: number | null = null;
  for (const value of values) {
    if (value === null) return null; // если у одной из котировок времени нет — не утверждаем его
    min = min === null ? value : Math.min(min, value);
  }
  return min;
}

function safeDiv(a: Decimal, b: Decimal, label: string): Decimal {
  const result = div(a, b);
  if (!result || !isPositive(result)) throw missingRate(label);
  return result;
}

/**
 * Чистая функция расчёта курса из готовых котировок (без сети).
 * rate = сколько единиц `to` в одной единице `from`.
 */
export function computeRate(
  from: Currency,
  to: Currency,
  quotes: ReadonlyMap<string, CoinQuote>,
): RateComputation {
  if (currencyKey(from) === currencyKey(to)) {
    return { rate: DECIMAL_ONE, route: 'same', updatedAt: null, fetchedAt: Date.now() };
  }

  // монета → обычная валюта: цена монеты в этой валюте
  if (from.kind === 'crypto' && to.kind === 'fiat') {
    const quote = quoteFor(quotes, from.id, from.symbol);
    return {
      rate: priceIn(quote, to.code, from.symbol),
      route: 'direct',
      updatedAt: quote.updatedAt,
      fetchedAt: quote.fetchedAt,
    };
  }

  // обычная валюта → монета: 1 / цена монеты в этой валюте
  if (from.kind === 'fiat' && to.kind === 'crypto') {
    const quote = quoteFor(quotes, to.id, to.symbol);
    return {
      rate: safeDiv(DECIMAL_ONE, priceIn(quote, from.code, to.symbol), to.symbol),
      route: 'direct',
      updatedAt: quote.updatedAt,
      fetchedAt: quote.fetchedAt,
    };
  }

  // монета → монета: отношение цен в USD
  if (from.kind === 'crypto' && to.kind === 'crypto') {
    const fromQuote = quoteFor(quotes, from.id, from.symbol);
    const toQuote = quoteFor(quotes, to.id, to.symbol);
    return {
      rate: safeDiv(priceIn(fromQuote, 'USD', from.symbol), priceIn(toQuote, 'USD', to.symbol), to.symbol),
      route: 'usd-cross',
      updatedAt: oldestTimestamp([fromQuote.updatedAt, toQuote.updatedAt]),
      fetchedAt: Math.min(fromQuote.fetchedAt, toQuote.fetchedAt),
    };
  }

  // обычная валюта → обычная валюта: через цену BTC в обеих валютах
  if (from.kind === 'fiat' && to.kind === 'fiat') {
    const bridge = quoteFor(quotes, BRIDGE_COIN_ID, 'BTC');
    return {
      rate: safeDiv(priceIn(bridge, to.code, 'BTC'), priceIn(bridge, from.code, 'BTC'), to.code),
      route: 'btc-bridge',
      updatedAt: bridge.updatedAt,
      fetchedAt: bridge.fetchedAt,
    };
  }

  throw missingRate(`${from.symbol}/${to.symbol}`);
}

/** Загружает котировки (одним запросом) и считает курс пары. */
export async function fetchRate(from: Currency, to: Currency, options: FetchOptions = {}): Promise<ConversionRate> {
  const fromKey = currencyKey(from);
  const toKey = currencyKey(to);
  if (fromKey === toKey) {
    return { fromKey, toKey, rate: DECIMAL_ONE, route: 'same', updatedAt: null, fetchedAt: Date.now() };
  }
  const quotes = await fetchQuotes(requiredCoinIds(from, to), options);
  const computed = computeRate(from, to, quotes);
  return { fromKey, toKey, ...computed };
}

/** Обратный курс из того же снимка котировок (to → from). */
export function invertRate(rate: ConversionRate): ConversionRate | null {
  const inverted = div(DECIMAL_ONE, rate.rate);
  if (!inverted || !isPositive(inverted)) return null;
  return { ...rate, fromKey: rate.toKey, toKey: rate.fromKey, rate: inverted };
}

/** Сумма × курс (точное умножение). */
export function convertAmount(amount: Decimal, rate: Decimal): Decimal {
  return mul(amount, rate);
}

// ─────────────────────────────────────────────────────────────────────────────
// Каталог монет (логотипы, названия, тикеры, CoinGecko ID)
// ─────────────────────────────────────────────────────────────────────────────

function httpsOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.startsWith('https://') ? value : null;
}

function mapMarketItem(raw: unknown): CryptoCurrency | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.id !== 'string' || typeof o.symbol !== 'string' || typeof o.name !== 'string') return null;
  return {
    kind: 'crypto',
    id: o.id,
    symbol: o.symbol.toUpperCase(),
    name: o.name,
    image: httpsOrNull(o.image),
    marketCapRank: typeof o.market_cap_rank === 'number' ? o.market_cap_rank : null,
  };
}

function mapSearchItem(raw: unknown): CryptoCurrency | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.id !== 'string' || typeof o.symbol !== 'string' || typeof o.name !== 'string') return null;
  return {
    kind: 'crypto',
    id: o.id,
    symbol: o.symbol.toUpperCase(),
    name: o.name,
    image: httpsOrNull(o.large) ?? httpsOrNull(o.thumb),
    marketCapRank: typeof o.market_cap_rank === 'number' ? o.market_cap_rank : null,
  };
}

function isCrypto(value: CryptoCurrency | null): value is CryptoCurrency {
  return value !== null;
}

/** Топ монет по капитализации (до 250) с логотипами. Только метаданные, без цен. */
export async function fetchTopCoins(
  options: FetchOptions & { limit?: number } = {},
): Promise<CryptoCurrency[]> {
  const now = Date.now();
  if (!options.force && topCoinsCache && now - topCoinsCache.loadedAt <= config.catalogCacheTtlMs) {
    return topCoinsCache.coins;
  }
  const data = await request<unknown>(
    '/coins/markets',
    {
      vs_currency: 'usd',
      order: 'market_cap_desc',
      per_page: Math.min(Math.max(options.limit ?? 250, 1), 250),
      page: 1,
      sparkline: false,
    },
    options.signal,
  );
  if (!Array.isArray(data)) throw new ConverterError('bad_response', 'Unexpected /coins/markets response');
  const coins = data.map(mapMarketItem).filter(isCrypto);
  if (coins.length === 0) throw new ConverterError('bad_response', 'Empty /coins/markets response');
  topCoinsCache = { coins, loadedAt: now };
  return coins;
}

/** Онлайн-поиск монет CoinGecko по названию/тикеру. */
export async function searchCoins(query: string, signal?: AbortSignal): Promise<CryptoCurrency[]> {
  const q = query.trim().slice(0, 64);
  if (q.length === 0) return [];
  const data = await request<unknown>('/search', { query: q }, signal);
  const coins = typeof data === 'object' && data !== null ? (data as { coins?: unknown }).coins : undefined;
  if (!Array.isArray(coins)) throw new ConverterError('bad_response', 'Unexpected /search response');
  return coins.map(mapSearchItem).filter(isCrypto);
}

/** Поиск монеты по точному CoinGecko ID. Не найдена → null. */
export async function lookupCoinById(id: string, signal?: AbortSignal): Promise<CryptoCurrency | null> {
  const clean = id.trim().toLowerCase().slice(0, 100);
  if (clean.length === 0) return null;
  const data = await request<unknown>(
    '/coins/markets',
    { vs_currency: 'usd', ids: clean, per_page: 1, page: 1, sparkline: false },
    signal,
  );
  if (!Array.isArray(data)) throw new ConverterError('bad_response', 'Unexpected /coins/markets response');
  const coin = data.map(mapMarketItem).filter(isCrypto)[0];
  return coin ?? null;
}
