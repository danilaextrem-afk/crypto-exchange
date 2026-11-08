import type { CryptoCurrency, Currency } from '../types/converter';

/** Уникальный ключ валюты: для монет — CoinGecko ID, а не тикер. */
export function currencyKey(currency: Currency): string {
  return currency.kind === 'fiat' ? `fiat:${currency.code}` : `crypto:${currency.id}`;
}

export function isSameCurrency(a: Currency, b: Currency): boolean {
  return currencyKey(a) === currencyKey(b);
}

/**
 * Объединяет два списка монет по CoinGecko ID. Приоритет у `primary`,
 * недостающие поля (логотип, ранг) добираются из `secondary`.
 */
export function mergeCoins(
  primary: readonly CryptoCurrency[],
  secondary: readonly CryptoCurrency[],
): CryptoCurrency[] {
  const byId = new Map<string, CryptoCurrency>();
  for (const coin of primary) {
    byId.set(coin.id, coin);
  }
  for (const coin of secondary) {
    const existing = byId.get(coin.id);
    if (!existing) {
      byId.set(coin.id, coin);
    } else {
      byId.set(coin.id, {
        ...existing,
        image: existing.image ?? coin.image ?? null,
        marketCapRank: existing.marketCapRank ?? coin.marketCapRank ?? null,
      });
    }
  }
  return Array.from(byId.values());
}

/** Подтягивает логотип/название монеты из загруженного каталога (по CoinGecko ID). */
export function enrichCurrency(currency: Currency, coins: readonly CryptoCurrency[]): Currency {
  if (currency.kind === 'fiat') return currency;
  const found = coins.find((coin) => coin.id === currency.id);
  if (!found) return currency;
  return {
    ...currency,
    symbol: found.symbol || currency.symbol,
    name: found.name || currency.name,
    image: found.image ?? currency.image ?? null,
    marketCapRank: found.marketCapRank ?? currency.marketCapRank ?? null,
  };
}
