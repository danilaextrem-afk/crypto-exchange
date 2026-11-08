import { CoinGeckoError } from './types';
import type { CoinOption, PriceMap } from './types';
import { MARKET_DATA_BASE_URL } from '../api/config';
import { marketFetch } from '../api/marketData';

/**
 * Сервис CoinGecko для портфеля. Независим от остального проекта.
 * Если в основном проекте уже есть клиент CoinGecko, можно заменить реализацию
 * fetchPrices/searchCoins/fetchTopCoins, сохранив сигнатуры (см. INTEGRATION.md).
 */

export interface CoinGeckoConfig {
  baseUrl: string;
  /** Необязательный ключ CoinGecko. Не задан по умолчанию. */
  apiKey?: string;
  /** Заголовок ключа: 'x-cg-demo-api-key' (Demo) или 'x-cg-pro-api-key' (Pro). */
  apiKeyHeader: string;
  timeoutMs: number;
}

const config: CoinGeckoConfig = {
  baseUrl: MARKET_DATA_BASE_URL, // VeltriX backend gateway: no API key in the app
  apiKeyHeader: 'x-cg-demo-api-key',
  timeoutMs: 12000,
};

export function configureCoinGecko(patch: Partial<CoinGeckoConfig>): void {
  Object.assign(config, patch);
}

async function request(path: string, params: Record<string, string>): Promise<unknown> {
  const query = Object.entries(params)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
  const url = `${config.baseUrl}${path}?${query}`;

  const headers: Record<string, string> = { Accept: 'application/json' };
  if (config.apiKey) headers[config.apiKeyHeader] = config.apiKey;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);

  let response: Response;
  try {
    response = await marketFetch(url, { headers, signal: controller.signal });
  } catch {
    if (controller.signal.aborted) {
      throw new CoinGeckoError('timeout', 'CoinGecko не ответил вовремя.');
    }
    throw new CoinGeckoError('network', 'Нет соединения с CoinGecko.');
  } finally {
    clearTimeout(timer);
  }

  if (response.status === 429) {
    throw new CoinGeckoError('rate_limit', 'Превышен лимит запросов CoinGecko.', 429);
  }
  if (!response.ok) {
    throw new CoinGeckoError('http', `CoinGecko вернул ошибку ${response.status}.`, response.status);
  }

  try {
    return (await response.json()) as unknown;
  } catch {
    throw new CoinGeckoError('parse', 'Не удалось разобрать ответ CoinGecko.');
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

const PRICE_CHUNK_SIZE = 50;

/**
 * Цены всех монет пакетным запросом /simple/price (по 50 ID на запрос).
 * Монеты, для которых CoinGecko не вернул цену, в результат не попадают.
 */
export async function fetchPrices(coinIds: string[], vsCurrency = 'usd'): Promise<PriceMap> {
  const ids = Array.from(new Set(coinIds.filter((id) => id.length > 0)));
  if (ids.length === 0) return {};

  const vs = vsCurrency.toLowerCase();
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += PRICE_CHUNK_SIZE) {
    chunks.push(ids.slice(i, i + PRICE_CHUNK_SIZE));
  }

  const responses = await Promise.all(
    chunks.map((chunk) =>
      request('/simple/price', { ids: chunk.join(','), vs_currencies: vs }),
    ),
  );

  const result: PriceMap = {};
  for (const data of responses) {
    if (!isRecord(data)) throw new CoinGeckoError('parse', 'Неожиданный формат ответа CoinGecko.');
    for (const [id, value] of Object.entries(data)) {
      if (isRecord(value)) {
        const price = value[vs];
        if (typeof price === 'number' && Number.isFinite(price)) result[id] = price;
      }
    }
  }
  return result;
}

function toOption(v: unknown): CoinOption | null {
  if (!isRecord(v)) return null;
  const { id, name, symbol } = v;
  if (typeof id !== 'string' || typeof name !== 'string' || typeof symbol !== 'string') return null;
  const image =
    typeof v.image === 'string' ? v.image
    : typeof v.large === 'string' ? v.large
    : typeof v.thumb === 'string' ? v.thumb
    : null;
  const rank = typeof v.market_cap_rank === 'number' ? v.market_cap_rank : null;
  return { id, name, symbol: symbol.toUpperCase(), image, marketCapRank: rank };
}

/** Поиск монет по названию или тикеру. Возвращает CoinGecko ID. */
export async function searchCoins(query: string): Promise<CoinOption[]> {
  const q = query.trim();
  if (q === '') return [];
  const data = await request('/search', { query: q });
  if (!isRecord(data) || !Array.isArray(data.coins)) {
    throw new CoinGeckoError('parse', 'Неожиданный формат ответа CoinGecko.');
  }
  return (data.coins as unknown[])
    .map(toOption)
    .filter((c): c is CoinOption => c !== null)
    .slice(0, 20);
}

/** Крупнейшие монеты по капитализации (одним запросом) — список по умолчанию в форме. */
export async function fetchTopCoins(vsCurrency = 'usd', limit = 50): Promise<CoinOption[]> {
  const data = await request('/coins/markets', {
    vs_currency: vsCurrency.toLowerCase(),
    order: 'market_cap_desc',
    per_page: String(limit),
    page: '1',
    sparkline: 'false',
  });
  if (!Array.isArray(data)) {
    throw new CoinGeckoError('parse', 'Неожиданный формат ответа CoinGecko.');
  }
  return (data as unknown[]).map(toOption).filter((c): c is CoinOption => c !== null);
}

export function describePriceError(error: unknown): string {
  if (error instanceof CoinGeckoError) {
    switch (error.kind) {
      case 'network':
        return 'Нет соединения с интернетом. Проверьте сеть и повторите.';
      case 'timeout':
        return 'CoinGecko отвечает слишком долго. Повторите попытку.';
      case 'rate_limit':
        return 'Превышен лимит запросов CoinGecko. Повторите через минуту.';
      case 'http':
        return `CoinGecko временно недоступен (код ${error.status ?? '—'}).`;
      case 'parse':
        return 'Получен непонятный ответ от CoinGecko. Повторите позже.';
    }
  }
  return 'Не удалось получить цены. Повторите попытку.';
}
