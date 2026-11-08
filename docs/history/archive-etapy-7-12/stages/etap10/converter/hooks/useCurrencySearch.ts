import { useEffect, useMemo, useState } from 'react';

import { lookupCoinById, searchCoins } from '../services/converterService';
import type { CryptoCurrency } from '../types/converter';
import type { CurrencySearchResult } from '../utils/search';
import { searchCurrencies } from '../utils/search';

export type RemoteSearchStatus = 'idle' | 'loading' | 'error';

const DEBOUNCE_MS = 450;
const MIN_REMOTE_QUERY_LENGTH = 2;
const ID_LIKE = /^[a-z0-9][a-z0-9._-]*$/;

export interface CurrencySearch extends CurrencySearchResult {
  remoteStatus: RemoteSearchStatus;
}

/**
 * Поиск по тикеру, названию и CoinGecko ID: мгновенно по загруженному каталогу,
 * плюс онлайн-поиск CoinGecko (с задержкой) для монет вне каталога.
 * Если запрос похож на CoinGecko ID, дополнительно проверяется точное совпадение ID.
 */
export function useCurrencySearch(
  query: string,
  baseCoins: readonly CryptoCurrency[],
  enabled: boolean,
): CurrencySearch {
  const [remote, setRemote] = useState<readonly CryptoCurrency[]>([]);
  const [remoteStatus, setRemoteStatus] = useState<RemoteSearchStatus>('idle');

  useEffect(() => {
    const q = query.trim();
    if (!enabled || q.length < MIN_REMOTE_QUERY_LENGTH) {
      setRemote([]);
      setRemoteStatus('idle');
      return undefined;
    }

    const controller = new AbortController();
    setRemoteStatus('loading');

    const timer = setTimeout(() => {
      void (async () => {
        try {
          const found = await searchCoins(q, controller.signal);
          const lower = q.toLowerCase();
          let extra: CryptoCurrency[] = [];
          if (ID_LIKE.test(lower) && !found.some((coin) => coin.id === lower)) {
            const byId = await lookupCoinById(lower, controller.signal);
            if (byId) extra = [byId];
          }
          if (controller.signal.aborted) return;
          setRemote([...found, ...extra]);
          setRemoteStatus('idle');
        } catch {
          if (controller.signal.aborted) return;
          setRemote([]);
          setRemoteStatus('error');
        }
      })();
    }, DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, enabled]);

  const results = useMemo(() => searchCurrencies(query, baseCoins, remote), [query, baseCoins, remote]);

  return { ...results, remoteStatus };
}
