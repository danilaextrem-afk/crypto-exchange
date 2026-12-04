import type { CandleInterval } from '../api/contracts';

/**
 * What the user is looking at in the terminal: the pair and the chart interval. AI Assistant sends
 * them with a question (only these two names — the server reads the numbers itself), so «почему
 * цена так изменилась?» is about the chart on the screen. Kept in memory only.
 */
export interface MarketFocus {
  readonly symbol: string | null;
  readonly interval: CandleInterval | null;
}

let focus: MarketFocus = { symbol: null, interval: null };
const listeners = new Set<() => void>();

export function getMarketFocus(): MarketFocus {
  return focus;
}

export function setMarketFocus(next: Partial<MarketFocus>): void {
  const merged = { ...focus, ...next };
  if (merged.symbol === focus.symbol && merged.interval === focus.interval) return;
  focus = merged;
  for (const l of listeners) l();
}

export function subscribeMarketFocus(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
