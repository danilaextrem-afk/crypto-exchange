import type { Coin } from '../types/market';

/**
 * Phase 11: «Пульс рынка» from the coin list the app already loaded (CoinGecko, one request): leaders
 * of growth and fall over 24 h, the biggest turnover and the strongest movers. Stablecoins are left out
 * of the movers (their «move» is noise around $1). Coins without the figure are skipped, never zero.
 */
const STABLE = new Set(['USDT', 'USDC', 'DAI', 'FDUSD', 'TUSD', 'USDE', 'PYUSD', 'USDD', 'BUSD']);

export interface Pulse {
  readonly gainers: Coin[];
  readonly losers: Coin[];
  readonly volume: Coin[];
  readonly movers: Coin[];
}

export function marketPulse(coins: readonly Coin[], size = 3): Pulse {
  const priced = coins.filter((c) => c.change24hPercent !== null && Number.isFinite(c.change24hPercent) && !STABLE.has(c.symbol.toUpperCase()));
  const byChange = [...priced].sort((a, b) => (b.change24hPercent as number) - (a.change24hPercent as number));
  return {
    gainers: byChange.filter((c) => (c.change24hPercent as number) > 0).slice(0, size),
    losers: [...byChange].reverse().filter((c) => (c.change24hPercent as number) < 0).slice(0, size),
    volume: coins.filter((c) => c.volume24hUsd !== null).sort((a, b) => (b.volume24hUsd as number) - (a.volume24hUsd as number)).slice(0, size),
    movers: [...priced].sort((a, b) => Math.abs(b.change24hPercent as number) - Math.abs(a.change24hPercent as number)).slice(0, size),
  };
}
