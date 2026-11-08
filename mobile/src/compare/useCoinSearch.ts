import { useEffect, useState } from 'react';

import { describeCoinGeckoError, searchCoins } from '../priceAlerts/services/coinGeckoService';
import type { CoinOption } from '../priceAlerts/types/priceAlert';

/**
 * Search of CoinGecko coins through the VeltriX gateway, 350 ms after the user stops typing, so a
 * word typed letter by letter makes one request. Reuses the search of price alerts (same source,
 * same parsing). An old answer never replaces a newer one.
 */
export function useCoinSearch(query: string): { results: CoinOption[]; loading: boolean; error: string | null } {
  const [state, setState] = useState<{ results: CoinOption[]; loading: boolean; error: string | null }>({ results: [], loading: false, error: null });
  const q = query.trim();
  useEffect(() => {
    if (q.length < 2) {
      setState({ results: [], loading: false, error: null });
      return undefined;
    }
    let alive = true;
    setState((s) => ({ ...s, loading: true, error: null }));
    const timer = setTimeout(() => {
      searchCoins(q)
        .then((results) => {
          if (alive) setState({ results: results.slice(0, 6), loading: false, error: null });
        })
        .catch((e: unknown) => {
          if (alive) setState({ results: [], loading: false, error: describeCoinGeckoError(e) });
        });
    }, 350);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [q]);
  return state;
}
