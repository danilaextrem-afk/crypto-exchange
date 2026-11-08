import { useCallback, useEffect, useState } from 'react';

import { POPULAR_COINS } from '../constants/currencies';
import { fetchTopCoins, toConverterError } from '../services/converterService';
import type { ConverterError, CryptoCurrency } from '../types/converter';
import { mergeCoins } from '../utils/currency';

export type CatalogStatus = 'loading' | 'ready' | 'error';

export interface CurrencyCatalog {
  /** Топ монет с логотипами; до загрузки — резервный список популярных (без логотипов). */
  coins: readonly CryptoCurrency[];
  status: CatalogStatus;
  error: ConverterError | null;
  reload: () => void;
}

/** Загружает каталог монет (метаданные и логотипы) — один запрос /coins/markets. */
export function useCurrencyCatalog(): CurrencyCatalog {
  const [coins, setCoins] = useState<readonly CryptoCurrency[]>(POPULAR_COINS);
  const [status, setStatus] = useState<CatalogStatus>('loading');
  const [error, setError] = useState<ConverterError | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setStatus('loading');
    fetchTopCoins({ signal: controller.signal, force: reloadToken > 0 })
      .then((list) => {
        if (controller.signal.aborted) return;
        setCoins(mergeCoins(list, POPULAR_COINS));
        setError(null);
        setStatus('ready');
      })
      .catch((e: unknown) => {
        if (controller.signal.aborted) return;
        setError(toConverterError(e));
        setStatus('error');
      });
    return () => controller.abort();
  }, [reloadToken]);

  const reload = useCallback(() => setReloadToken((value) => value + 1), []);

  return { coins, status, error, reload };
}
