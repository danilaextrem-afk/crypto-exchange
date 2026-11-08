/** Монета с рыночными данными. Любое числовое поле может быть null, если источник его не вернул. */
export interface Coin {
  readonly id: string;
  /** Тикер в верхнем регистре, например «BTC». */
  readonly symbol: string;
  readonly name: string;
  readonly imageUrl: string | null;
  readonly priceUsd: number | null;
  readonly change24hPercent: number | null;
  readonly marketCapUsd: number | null;
  readonly volume24hUsd: number | null;
  /** Место по капитализации. */
  readonly rank: number | null;
  /**
   * Максимум и минимум цены за 24 часа. Приходят в том же ответе, что и список рынка (лишних запросов нет).
   * Необязательные: места, где монеты создаются вручную, менять не нужно.
   */
  readonly high24hUsd?: number | null;
  readonly low24hUsd?: number | null;
}

export type SortKey = 'rank' | 'price' | 'change' | 'name';
export type SortDirection = 'asc' | 'desc';

export interface SortState {
  readonly key: SortKey;
  readonly direction: SortDirection;
}

/** Одна точка графика цены. */
export interface PricePoint {
  /** Время в миллисекундах от 1970 года (UNIX). */
  readonly time: number;
  readonly price: number;
}

export type ChartPeriod = '24H' | '7D' | '30D' | '90D' | '1Y';
