import type { Coin, SortDirection, SortKey, SortState } from '../types/market';

export const DEFAULT_SORT: SortState = { key: 'rank', direction: 'asc' };

/** Направление, которое включается при первом нажатии на критерий. */
export const DEFAULT_DIRECTION: Readonly<Record<SortKey, SortDirection>> = {
  rank: 'asc',
  price: 'desc',
  change: 'desc',
  name: 'asc',
};

/** Поиск по названию и тикеру без учёта регистра. Пустой запрос возвращает всё. */
export function filterCoins(coins: readonly Coin[], query: string): Coin[] {
  const needle = query.trim().toLowerCase();
  if (needle === '') return [...coins];
  return coins.filter(
    (coin) => coin.name.toLowerCase().includes(needle) || coin.symbol.toLowerCase().includes(needle),
  );
}

type SortValue = number | string | null;

function sortValue(coin: Coin, key: SortKey): SortValue {
  switch (key) {
    case 'rank':
      return coin.rank;
    case 'price':
      return coin.priceUsd;
    case 'change':
      return coin.change24hPercent;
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

/** Возвращает новый отсортированный массив, исходный не меняется. */
export function sortCoins(coins: readonly Coin[], sort: SortState): Coin[] {
  const factor = sort.direction === 'asc' ? 1 : -1;
  return [...coins].sort(
    (a, b) =>
      compareNullable(sortValue(a, sort.key), sortValue(b, sort.key), factor) ||
      compareNullable(a.rank, b.rank, 1),
  );
}

export interface Movers {
  readonly gainers: Coin[];
  readonly losers: Coin[];
}

/** Лидеры роста и падения за сутки. В «лидеры роста» попадают только монеты с плюсом, в «падения» — с минусом. */
export function getMovers(coins: readonly Coin[], count: number): Movers {
  const withChange = coins.filter((coin) => coin.change24hPercent !== null);
  const descending = [...withChange].sort(
    (a, b) => (b.change24hPercent ?? 0) - (a.change24hPercent ?? 0),
  );
  const gainers = descending.filter((coin) => (coin.change24hPercent ?? 0) > 0).slice(0, count);
  const losers = descending
    .filter((coin) => (coin.change24hPercent ?? 0) < 0)
    .reverse()
    .slice(0, count);
  return { gainers, losers };
}
