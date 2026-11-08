import type { Coin, SortDirection } from '../types/market';
import { parseNumberInput } from './numberInput';

/* ---------- Сортировка ---------- */

export type ExplorerSortKey = 'marketCap' | 'price' | 'change24h' | 'change7d' | 'volume' | 'name';

export interface ExplorerSort {
  readonly key: ExplorerSortKey;
  readonly direction: SortDirection;
}

export const DEFAULT_EXPLORER_SORT: ExplorerSort = { key: 'marketCap', direction: 'desc' };

/** Направление, которое включается при первом нажатии на критерий. */
export const DEFAULT_EXPLORER_DIRECTION: Readonly<Record<ExplorerSortKey, SortDirection>> = {
  marketCap: 'desc',
  price: 'desc',
  change24h: 'desc',
  change7d: 'desc',
  volume: 'desc',
  name: 'asc',
};

type SortValue = number | string | null;

function sortValue(coin: Coin, key: ExplorerSortKey): SortValue {
  switch (key) {
    case 'marketCap':
      return coin.marketCapUsd;
    case 'price':
      return coin.priceUsd;
    case 'change24h':
      return coin.change24hPercent;
    case 'change7d':
      return coin.change7dPercent ?? null;
    case 'volume':
      return coin.volume24hUsd;
    case 'name':
      return coin.name;
  }
}

/** Пустые значения всегда уходят в конец списка, при любом направлении. */
function compareNullable(a: SortValue, b: SortValue, factor: number): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  if (typeof a === 'string' && typeof b === 'string') return factor * a.localeCompare(b);
  if (typeof a === 'number' && typeof b === 'number') return factor * (a - b);
  return 0;
}

/** Новый отсортированный массив; исходный не меняется. При равенстве порядок задаёт место по капитализации. */
export function sortExplorerCoins(coins: readonly Coin[], sort: ExplorerSort): Coin[] {
  const factor = sort.direction === 'asc' ? 1 : -1;
  return [...coins].sort(
    (a, b) =>
      compareNullable(sortValue(a, sort.key), sortValue(b, sort.key), factor) ||
      compareNullable(a.rank, b.rank, 1),
  );
}

/* ---------- Поиск ---------- */

/** Поиск по названию и тикеру без учёта регистра. Пустой запрос подходит всем. */
export function matchesQuery(coin: Coin, query: string): boolean {
  const needle = query.trim().toLowerCase();
  return needle === '' || coin.name.toLowerCase().includes(needle) || coin.symbol.toLowerCase().includes(needle);
}

/* ---------- Фильтры ---------- */

export type ChangePeriod = '24h' | '7d';
export type TrendFilter = 'any' | 'up' | 'down';

export interface MarketFilters {
  readonly minPrice: number | null;
  readonly maxPrice: number | null;
  readonly minMarketCap: number | null;
  readonly minVolume: number | null;
  /** Рост или падение цены; относится к периоду changePeriod. */
  readonly trend: TrendFilter;
  /** Для какого периода (24 часа или 7 дней) считаются «рост/падение» и диапазон процентов. */
  readonly changePeriod: ChangePeriod;
  readonly minChangePercent: number | null;
  readonly maxChangePercent: number | null;
}

export const NO_FILTERS: MarketFilters = {
  minPrice: null,
  maxPrice: null,
  minMarketCap: null,
  minVolume: null,
  trend: 'any',
  changePeriod: '24h',
  minChangePercent: null,
  maxChangePercent: null,
};

/** Сколько условий включено (период сам по себе условием не считается). */
export function countActiveFilters(filters: MarketFilters): number {
  const values = [
    filters.minPrice,
    filters.maxPrice,
    filters.minMarketCap,
    filters.minVolume,
    filters.minChangePercent,
    filters.maxChangePercent,
  ];
  return values.filter((value) => value !== null).length + (filters.trend === 'any' ? 0 : 1);
}

/** Предупреждения о противоречивых условиях (минимум больше максимума). */
export function getFilterWarnings(filters: MarketFilters): string[] {
  const warnings: string[] = [];
  if (filters.minPrice !== null && filters.maxPrice !== null && filters.minPrice > filters.maxPrice) {
    warnings.push('Минимальная цена больше максимальной: монет не будет.');
  }
  if (
    filters.minChangePercent !== null &&
    filters.maxChangePercent !== null &&
    filters.minChangePercent > filters.maxChangePercent
  ) {
    warnings.push('Минимум изменения больше максимума: монет не будет.');
  }
  return warnings;
}

function changeValue(coin: Coin, period: ChangePeriod): number | null {
  return period === '24h' ? coin.change24hPercent : (coin.change7dPercent ?? null);
}

export interface FilterResult {
  readonly coins: Coin[];
  /** Сколько монет исключено только потому, что у них нет данных для включённого условия. */
  readonly excludedForMissingData: number;
}

/**
 * Применяет фильтры к уже загруженным монетам. Если для включённого условия у монеты нет данных
 * (null), монета в результат не попадает и считается отдельно; отсутствующее значение не заменяется нулём.
 */
export function applyFilters(coins: readonly Coin[], filters: MarketFilters): FilterResult {
  const priceActive = filters.minPrice !== null || filters.maxPrice !== null;
  const changeActive = filters.trend !== 'any' || filters.minChangePercent !== null || filters.maxChangePercent !== null;

  const passed: Coin[] = [];
  let excludedForMissingData = 0;

  for (const coin of coins) {
    let missing = false;
    let ok = true;

    if (priceActive) {
      if (coin.priceUsd === null) missing = true;
      else if (
        (filters.minPrice !== null && coin.priceUsd < filters.minPrice) ||
        (filters.maxPrice !== null && coin.priceUsd > filters.maxPrice)
      ) {
        ok = false;
      }
    }
    if (filters.minMarketCap !== null) {
      if (coin.marketCapUsd === null) missing = true;
      else if (coin.marketCapUsd < filters.minMarketCap) ok = false;
    }
    if (filters.minVolume !== null) {
      if (coin.volume24hUsd === null) missing = true;
      else if (coin.volume24hUsd < filters.minVolume) ok = false;
    }
    if (changeActive) {
      const change = changeValue(coin, filters.changePeriod);
      if (change === null) missing = true;
      else if (
        (filters.trend === 'up' && !(change > 0)) ||
        (filters.trend === 'down' && !(change < 0)) ||
        (filters.minChangePercent !== null && change < filters.minChangePercent) ||
        (filters.maxChangePercent !== null && change > filters.maxChangePercent)
      ) {
        ok = false;
      }
    }

    if (ok && !missing) passed.push(coin);
    else if (ok && missing) excludedForMissingData += 1;
  }
  return { coins: passed, excludedForMissingData };
}

/* ---------- Форма фильтров (то, что вводит пользователь) ---------- */

export interface FilterForm {
  readonly minPrice: string;
  readonly maxPrice: string;
  readonly minMarketCap: string;
  readonly minVolume: string;
  readonly minChange: string;
  readonly maxChange: string;
  readonly trend: TrendFilter;
  readonly changePeriod: ChangePeriod;
}

export const EMPTY_FILTER_FORM: FilterForm = {
  minPrice: '',
  maxPrice: '',
  minMarketCap: '',
  minVolume: '',
  minChange: '',
  maxChange: '',
  trend: 'any',
  changePeriod: '24h',
};

export type NumericFormField = 'minPrice' | 'maxPrice' | 'minMarketCap' | 'minVolume' | 'minChange' | 'maxChange';

/** Переводит введённый текст в числа. Непонятный текст не ломает список: поле просто не применяется и помечается. */
export function parseFilterForm(form: FilterForm): { filters: MarketFilters; invalid: readonly NumericFormField[] } {
  const invalid: NumericFormField[] = [];
  const read = (field: NumericFormField, allowSuffix: boolean): number | null => {
    const parsed = parseNumberInput(form[field], { allowSuffix });
    if (parsed.kind === 'invalid') invalid.push(field);
    return parsed.kind === 'ok' ? parsed.value : null;
  };
  const filters: MarketFilters = {
    minPrice: read('minPrice', true),
    maxPrice: read('maxPrice', true),
    minMarketCap: read('minMarketCap', true),
    minVolume: read('minVolume', true),
    trend: form.trend,
    changePeriod: form.changePeriod,
    minChangePercent: read('minChange', false),
    maxChangePercent: read('maxChange', false),
  };
  return { filters, invalid };
}

/* ---------- Всё вместе: поиск → фильтры → сортировка ---------- */

export interface ExploreOptions {
  readonly query: string;
  readonly filters: MarketFilters;
  readonly sort: ExplorerSort;
}

export interface ExploreResult {
  readonly coins: Coin[];
  readonly excludedForMissingData: number;
}

export function exploreCoins(coins: readonly Coin[], { query, filters, sort }: ExploreOptions): ExploreResult {
  const searched = coins.filter((coin) => matchesQuery(coin, query));
  const filtered = applyFilters(searched, filters);
  return { coins: sortExplorerCoins(filtered.coins, sort), excludedForMissingData: filtered.excludedForMissingData };
}
