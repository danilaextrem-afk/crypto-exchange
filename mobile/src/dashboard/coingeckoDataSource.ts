import { DashboardDataError } from './errors';
import type { DashboardCoin, DashboardDataSource, GlobalMarketStats } from './types';
import { MARKET_DATA_BASE_URL } from '../api/config';
import { marketFetch } from '../api/marketData';

/** VeltriX backend gateway (/v1/cg): CoinGecko's JSON, cached on the server, key never in the app. */
const DEFAULT_BASE_URL = MARKET_DATA_BASE_URL;
const DEFAULT_TIMEOUT_MS = 12_000;
const TOP_COINS_LIMIT = 100;

export interface CoinGeckoDataSourceOptions {
  /** Для платного/Demo-плана: например 'https://pro-api.coingecko.com/api/v3'. */
  readonly baseUrl?: string;
  /** Заголовки (например ключ API). Ключ передаёт приложение, в модуле секретов нет. */
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Число или null. Пустые значения и нечисла не превращаются в 0. */
export function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

export function parseGlobalStats(payload: unknown): GlobalMarketStats {
  const data = isRecord(payload) ? payload.data : undefined;
  if (!isRecord(data)) throw new DashboardDataError('invalid_data', 'Нет поля data в ответе /global');
  const cap = isRecord(data.total_market_cap) ? data.total_market_cap : {};
  const volume = isRecord(data.total_volume) ? data.total_volume : {};
  const dominance = isRecord(data.market_cap_percentage) ? data.market_cap_percentage : {};
  return {
    totalMarketCapUsd: asNumber(cap.usd),
    totalVolume24hUsd: asNumber(volume.usd),
    btcDominancePercent: asNumber(dominance.btc),
    marketCapChange24hPercent: asNumber(data.market_cap_change_percentage_24h_usd),
  };
}

export function parseCoins(payload: unknown): DashboardCoin[] {
  if (!Array.isArray(payload)) throw new DashboardDataError('invalid_data', 'Ответ не является списком монет');
  const coins: DashboardCoin[] = [];
  for (const item of payload as unknown[]) {
    if (!isRecord(item)) continue;
    const id = asString(item.id);
    const name = asString(item.name);
    const symbol = asString(item.symbol);
    if (id === null || name === null || symbol === null) continue; // запись без идентификации не показываем
    coins.push({
      id,
      name,
      symbol: symbol.toUpperCase(),
      imageUrl: asString(item.image),
      priceUsd: asNumber(item.current_price),
      change24hPercent: asNumber(item.price_change_percentage_24h),
      marketCapUsd: asNumber(item.market_cap),
      volume24hUsd: asNumber(item.total_volume),
      rank: asNumber(item.market_cap_rank),
    });
  }
  return coins;
}

/** Источник данных на основе публичного API CoinGecko. Для дашборда нужно всего 2 запроса (+1 для избранного вне топа). */
export function createCoinGeckoDataSource(options: CoinGeckoDataSourceOptions = {}): DashboardDataSource {
  const { baseUrl = DEFAULT_BASE_URL, headers, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = marketFetch } = options;

  async function getJson(path: string, signal?: AbortSignal): Promise<unknown> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onExternalAbort = (): void => controller.abort();
    signal?.addEventListener('abort', onExternalAbort);

    try {
      const response = await fetchImpl(`${baseUrl}${path}`, {
        headers: { Accept: 'application/json', ...headers },
        signal: controller.signal,
      });
      if (response.status === 429) throw new DashboardDataError('rate_limit', 'HTTP 429', 429);
      if (response.status >= 500) throw new DashboardDataError('server', `HTTP ${response.status}`, response.status);
      if (!response.ok) throw new DashboardDataError('http', `HTTP ${response.status}`, response.status);
      try {
        return await response.json();
      } catch {
        throw new DashboardDataError('invalid_data', 'Ответ не является JSON');
      }
    } catch (caught: unknown) {
      if (caught instanceof DashboardDataError) throw caught;
      if (signal?.aborted) throw caught; // отмена вызывающей стороной — не ошибка данных
      if (timedOut) throw new DashboardDataError('timeout', 'Превышено время ожидания');
      throw new DashboardDataError('network', caught instanceof Error ? caught.message : 'Сетевая ошибка');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  return {
    async fetchGlobalStats(signal) {
      return parseGlobalStats(await getJson('/global', signal));
    },
    async fetchTopCoins(signal) {
      return parseCoins(
        await getJson(
          `/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=${TOP_COINS_LIMIT}&page=1&sparkline=false&price_change_percentage=24h`,
          signal,
        ),
      );
    },
    async fetchCoinsByIds(ids, signal) {
      if (ids.length === 0) return [];
      const list = ids.map((id) => encodeURIComponent(id)).join(',');
      return parseCoins(
        await getJson(
          `/coins/markets?vs_currency=usd&ids=${list}&order=market_cap_desc&per_page=${Math.min(ids.length, 250)}&page=1&sparkline=false&price_change_percentage=24h`,
          signal,
        ),
      );
    },
  };
}
