import type { ChartPeriod, Coin, CoinCategory, PricePoint } from '../types/market';
import { MARKET_DATA_BASE_URL } from '../api/config';
import { marketFetch } from '../api/marketData';

/**
 * Источник рыночных данных: публичный API CoinGecko (без ключа).
 * Ключи и секреты в код приложения не кладём: всё, что попало в приложение, можно извлечь.
 * Бесплатный доступ ограничен по числу запросов — это учтено в обработке ошибок.
 */
// All market data goes through the VeltriX backend gateway (/v1/cg): one cache, key stays on the server.
const BASE_URL = MARKET_DATA_BASE_URL;
export const DEFAULT_PER_PAGE = 100;
const DEFAULT_TIMEOUT_MS = 12_000;

export type MarketErrorKind = 'network' | 'timeout' | 'rate_limit' | 'server' | 'invalid_data';

export class MarketApiError extends Error {
  readonly kind: MarketErrorKind;

  constructor(kind: MarketErrorKind, message: string) {
    super(message);
    this.name = 'MarketApiError';
    this.kind = kind;
  }
}

/** Проверка по имени, а не instanceof: надёжнее после транспиляции классов. */
export function isMarketApiError(value: unknown): value is MarketApiError {
  return value instanceof Error && value.name === 'MarketApiError';
}

/** Тексты для пользователя (экран ошибки). */
export function describeMarketError(kind: MarketErrorKind): { title: string; message: string } {
  switch (kind) {
    case 'network':
      return { title: 'Нет соединения', message: 'Проверьте интернет и попробуйте ещё раз.' };
    case 'timeout':
      return { title: 'Сервер долго не отвечает', message: 'Попробуйте ещё раз через минуту.' };
    case 'rate_limit':
      return {
        title: 'Слишком много запросов',
        message: 'Бесплатный источник данных ограничивает число запросов. Подождите минуту и повторите.',
      };
    case 'server':
      return { title: 'Источник данных недоступен', message: 'Попробуйте позже.' };
    case 'invalid_data':
      return { title: 'Получены некорректные данные', message: 'Попробуйте обновить позже.' };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** Превращает ответ сервера в список монет. Битые записи пропускает, а не роняет приложение. */
export function parseCoins(payload: unknown): Coin[] {
  if (!Array.isArray(payload)) {
    throw new MarketApiError('invalid_data', 'Ответ сервера не является списком монет');
  }
  const coins: Coin[] = [];
  for (const item of payload as unknown[]) {
    if (!isRecord(item)) continue;
    const id = asString(item.id);
    const symbol = asString(item.symbol);
    const name = asString(item.name);
    if (id === null || symbol === null || name === null) continue;
    coins.push({
      id,
      symbol: symbol.toUpperCase(),
      name,
      imageUrl: asString(item.image),
      priceUsd: asNumber(item.current_price),
      change24hPercent: asNumber(item.price_change_percentage_24h),
      marketCapUsd: asNumber(item.market_cap),
      volume24hUsd: asNumber(item.total_volume),
      rank: asNumber(item.market_cap_rank),
      high24hUsd: asNumber(item.high_24h),
      low24hUsd: asNumber(item.low_24h),
      change7dPercent: asNumber(item.price_change_percentage_7d_in_currency),
    });
  }
  if (payload.length > 0 && coins.length === 0) {
    throw new MarketApiError('invalid_data', 'Ни одну запись из ответа не удалось прочитать');
  }
  return coins;
}

interface RequestOptions {
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly fetchImpl: typeof fetch;
}

/** Общий GET-запрос с таймаутом, отменой и понятными видами ошибок. Возвращает разобранный JSON. */
async function getJson(url: string, { timeoutMs, signal, fetchImpl }: RequestOptions): Promise<unknown> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onExternalAbort = (): void => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onExternalAbort);
  }

  try {
    let response: Response;
    try {
      response = await fetchImpl(url, { signal: controller.signal, headers: { Accept: 'application/json' } });
    } catch (error) {
      if (timedOut) throw new MarketApiError('timeout', 'Превышено время ожидания ответа');
      if (signal?.aborted) throw error; // отмена со стороны вызывающего — не ошибка сети
      throw new MarketApiError('network', 'Не удалось связаться с сервером');
    }

    if (response.status === 429) throw new MarketApiError('rate_limit', 'Превышен лимит запросов');
    if (!response.ok) throw new MarketApiError('server', `Сервер ответил статусом ${response.status}`);

    try {
      return (await response.json()) as unknown;
    } catch {
      if (timedOut) throw new MarketApiError('timeout', 'Превышено время ожидания ответа');
      throw new MarketApiError('invalid_data', 'Ответ сервера не удалось прочитать');
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onExternalAbort);
  }
}

export interface FetchMarketsOptions {
  readonly perPage?: number;
  readonly timeoutMs?: number;
  /** Позволяет вызывающему коду отменить запрос (например, при уходе с экрана). */
  readonly signal?: AbortSignal;
  /** Подмена fetch для тестов. */
  readonly fetchImpl?: typeof fetch;
}

/** Загружает топ монет по капитализации в долларах США. */
export async function fetchMarkets(options: FetchMarketsOptions = {}): Promise<Coin[]> {
  const { perPage = DEFAULT_PER_PAGE, timeoutMs = DEFAULT_TIMEOUT_MS, signal, fetchImpl = marketFetch } = options;
  const url =
    `${BASE_URL}/coins/markets?vs_currency=usd&order=market_cap_desc` +
    `&per_page=${perPage}&page=1&sparkline=false&price_change_percentage=7d`;
  return parseCoins(await getJson(url, { timeoutMs, signal, fetchImpl }));
}

/** Разбирает ответ market_chart: массив пар [время_мс, цена]. Битые пары пропускает. */
export function parsePriceHistory(payload: unknown): PricePoint[] {
  if (!isRecord(payload) || !Array.isArray(payload.prices)) {
    throw new MarketApiError('invalid_data', 'Ответ сервера не содержит график цены');
  }
  const raw = payload.prices as unknown[];
  const points: PricePoint[] = [];
  for (const item of raw) {
    if (!Array.isArray(item)) continue;
    const time = asNumber(item[0]);
    const price = asNumber(item[1]);
    if (time === null || price === null) continue;
    points.push({ time, price });
  }
  if (raw.length > 0 && points.length === 0) {
    throw new MarketApiError('invalid_data', 'Ни одну точку графика не удалось прочитать');
  }
  return points.sort((a, b) => a.time - b.time);
}

/**
 * Сколько дней истории запрашивать для каждого периода.
 * Источник сам выбирает детализацию: сутки — каждые 5 минут, 2–90 дней — по часам, больше — по дням.
 * Бесплатный доступ даёт историю не глубже 365 дней, поэтому 1Y = 365.
 */
const CHART_DAYS: Readonly<Record<ChartPeriod, number>> = { '24H': 1, '7D': 7, '30D': 30, '90D': 90, '1Y': 365 };

export interface FetchPriceHistoryOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
}

/** Загружает историю цены монеты в долларах США за выбранный период. */
export async function fetchPriceHistory(
  coinId: string,
  period: ChartPeriod,
  options: FetchPriceHistoryOptions = {},
): Promise<PricePoint[]> {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, signal, fetchImpl = marketFetch } = options;
  const url = `${BASE_URL}/coins/${encodeURIComponent(coinId)}/market_chart?vs_currency=usd&days=${CHART_DAYS[period]}`;
  return parsePriceHistory(await getJson(url, { timeoutMs, signal, fetchImpl }));
}

/** Сколько монет CoinGecko отдаёт за один запрос (максимум per_page). */
const MAX_IDS_PER_REQUEST = 250;

export interface FetchCoinsByIdsOptions {
  /** Also ask for the 7-day change (same request; used by the comparison screen). */
  readonly includeChange7d?: boolean;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
}

/**
 * Загружает актуальные данные нескольких монет ОДНИМ запросом (параметр ids).
 * Порядок в ответе определяет источник; вызывающий код сам сопоставляет монеты по id.
 * Монеты, которых источник не знает, в ответ просто не попадают.
 */
export async function fetchCoinsByIds(
  ids: readonly string[],
  options: FetchCoinsByIdsOptions = {},
): Promise<Coin[]> {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, signal, fetchImpl = marketFetch, includeChange7d = false } = options;
  const unique = [...new Set(ids)].slice(0, MAX_IDS_PER_REQUEST);
  if (unique.length === 0) return [];
  const idsParam = unique.map((id) => encodeURIComponent(id)).join(',');
  const url =
    `${BASE_URL}/coins/markets?vs_currency=usd&ids=${idsParam}` +
    `&order=market_cap_desc&per_page=${MAX_IDS_PER_REQUEST}&page=1&sparkline=false` +
    (includeChange7d ? '&price_change_percentage=7d' : '');
  return parseCoins(await getJson(url, { timeoutMs, signal, fetchImpl }));
}

/** Разбирает ответ /coins/categories/list: массив { category_id, name }. Битые записи пропускает. */
export function parseCategories(payload: unknown): CoinCategory[] {
  if (!Array.isArray(payload)) {
    throw new MarketApiError('invalid_data', 'Ответ сервера не является списком категорий');
  }
  const raw = payload as unknown[];
  const categories: CoinCategory[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const id = asString(item.category_id);
    const name = asString(item.name);
    if (id === null || name === null) continue;
    categories.push({ id, name });
  }
  if (raw.length > 0 && categories.length === 0) {
    throw new MarketApiError('invalid_data', 'Ни одну категорию из ответа не удалось прочитать');
  }
  return categories;
}

export interface FetchCategoriesOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
}

/** Официальный список категорий CoinGecko (идентификаторы, которые принимает параметр category). */
export async function fetchCategoriesList(options: FetchCategoriesOptions = {}): Promise<CoinCategory[]> {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, signal, fetchImpl = marketFetch } = options;
  return parseCategories(await getJson(`${BASE_URL}/coins/categories/list`, { timeoutMs, signal, fetchImpl }));
}

export interface FetchCategoryMarketsOptions extends FetchCategoriesOptions {
  readonly perPage?: number;
}

/**
 * Топ монет одной категории по капитализации (одним запросом) вместе с изменением за 7 дней.
 * categoryId берётся из официального списка категорий, придумывать его нельзя.
 */
export async function fetchCategoryMarkets(
  categoryId: string,
  options: FetchCategoryMarketsOptions = {},
): Promise<Coin[]> {
  const { perPage = DEFAULT_PER_PAGE, timeoutMs = DEFAULT_TIMEOUT_MS, signal, fetchImpl = marketFetch } = options;
  const url =
    `${BASE_URL}/coins/markets?vs_currency=usd&category=${encodeURIComponent(categoryId)}` +
    `&order=market_cap_desc&per_page=${perPage}&page=1&sparkline=false&price_change_percentage=7d`;
  return parseCoins(await getJson(url, { timeoutMs, signal, fetchImpl }));
}
