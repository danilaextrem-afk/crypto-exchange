import { FIAT_CURRENCIES } from '../constants/currencies';
import type { CryptoCurrency, Currency, FiatCurrency } from '../types/converter';

export interface CurrencySearchResult {
  fiat: FiatCurrency[];
  crypto: CryptoCurrency[];
}

export function normalizeQuery(query: string): string {
  return query.trim().toLowerCase().replace(/\s+/g, ' ');
}

const NO_MATCH_REMOTE_SCORE = 7;

/** Меньше — лучше. null — не подходит. Поиск по тикеру, названию и CoinGecko ID. */
function score(currency: Currency, q: string): number | null {
  const symbol = currency.symbol.toLowerCase();
  const name = currency.name.toLowerCase();
  const id = currency.kind === 'crypto' ? currency.id.toLowerCase() : currency.code.toLowerCase();
  const aliases = currency.kind === 'fiat' ? currency.aliases.map((a) => a.toLowerCase()) : [];

  if (symbol === q) return 0;
  if (id === q) return 1;
  if (name === q || aliases.includes(q)) return 2;
  if (symbol.startsWith(q)) return 3;
  if (name.startsWith(q) || aliases.some((a) => a.startsWith(q))) return 4;
  if (id.startsWith(q)) return 5;
  if (name.includes(q) || id.includes(q) || aliases.some((a) => a.includes(q))) return 6;
  return null;
}

function rankOf(currency: Currency): number {
  if (currency.kind === 'fiat') return -1;
  return currency.marketCapRank ?? Number.MAX_SAFE_INTEGER;
}

function sortScored<T extends Currency>(items: { item: T; s: number }[]): T[] {
  return items
    .sort((a, b) => a.s - b.s || rankOf(a.item) - rankOf(b.item) || a.item.name.localeCompare(b.item.name))
    .map((entry) => entry.item);
}

/**
 * Локальный поиск по загруженному каталогу + результаты онлайн-поиска (`remote`).
 * Результаты онлайн-поиска считаются релевантными даже если не совпали с локальными правилами.
 */
export function searchCurrencies(
  query: string,
  base: readonly CryptoCurrency[],
  remote: readonly CryptoCurrency[] = [],
): CurrencySearchResult {
  const q = normalizeQuery(query);
  if (q === '') {
    return { fiat: [...FIAT_CURRENCIES], crypto: [...base] };
  }

  const fiat = sortScored(
    FIAT_CURRENCIES.flatMap((item) => {
      const s = score(item, q);
      return s === null ? [] : [{ item, s }];
    }),
  );

  const scored = new Map<string, { item: CryptoCurrency; s: number }>();
  for (const item of base) {
    const s = score(item, q);
    if (s !== null) scored.set(item.id, { item, s });
  }
  for (const item of remote) {
    if (scored.has(item.id)) continue;
    scored.set(item.id, { item, s: score(item, q) ?? NO_MATCH_REMOTE_SCORE });
  }

  return { fiat, crypto: sortScored(Array.from(scored.values())) };
}
