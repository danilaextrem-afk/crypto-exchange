import type { TradingPairView } from '../api/contracts';

/**
 * The DEMO trading pair of a coin, matched by CoinGecko id. Never by ticker: tickers are not unique
 * on CoinGecko (bridged and look-alike tokens reuse "ETH", "SOL"), and a ticker match would offer
 * trading of a different asset.
 */
export function pairForCoin(pairs: readonly TradingPairView[] | undefined, coinId: string | undefined): TradingPairView | undefined {
  if (pairs === undefined || coinId === undefined || coinId === '') return undefined;
  return pairs.find((pair) => pair.coinId !== null && pair.coinId === coinId);
}

/** The coin page of a DEMO pair, if the server linked it to a CoinGecko id. */
export function coinForPair(pairs: readonly TradingPairView[] | undefined, symbol: string | undefined): string | null {
  if (pairs === undefined || symbol === undefined) return null;
  return pairs.find((pair) => pair.symbol === symbol)?.coinId ?? null;
}
