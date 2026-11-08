/**
 * Монета в том виде, в каком её ждёт дашборд. Все поля, которых может не быть, допускают null:
 * отсутствующие данные никогда не заменяются нулём.
 * Тип структурно совместим с типичной моделью монеты из рыночного модуля (id, symbol, name, imageUrl,
 * priceUsd, change24hPercent, marketCapUsd, volume24hUsd, rank).
 */
export interface DashboardCoin {
  readonly id: string;
  readonly symbol: string;
  readonly name: string;
  readonly imageUrl?: string | null;
  readonly priceUsd: number | null;
  readonly change24hPercent: number | null;
  readonly marketCapUsd?: number | null;
  readonly volume24hUsd?: number | null;
  readonly rank?: number | null;
}

/** Глобальная статистика рынка. Недоступное значение — null. */
export interface GlobalMarketStats {
  readonly totalMarketCapUsd: number | null;
  readonly totalVolume24hUsd: number | null;
  readonly btcDominancePercent: number | null;
  readonly marketCapChange24hPercent: number | null;
}

export type DashboardErrorKind =
  | 'network'
  | 'timeout'
  | 'rate_limit'
  | 'server'
  | 'http'
  | 'invalid_data'
  | 'unknown';

/**
 * Источник данных дашборда. Можно передать свой (обёртка над существующим API-клиентом)
 * или использовать createCoinGeckoDataSource().
 */
export interface DashboardDataSource {
  /** Глобальные показатели рынка (CoinGecko: /global). */
  fetchGlobalStats(signal?: AbortSignal): Promise<GlobalMarketStats>;
  /** Топ монет по капитализации в USD, примерно 100 штук, в порядке убывания капитализации. */
  fetchTopCoins(signal?: AbortSignal): Promise<readonly DashboardCoin[]>;
  /** Необязательно: монеты по id, чтобы показать избранное, которого нет в топе. */
  fetchCoinsByIds?(ids: readonly string[], signal?: AbortSignal): Promise<readonly DashboardCoin[]>;
}
