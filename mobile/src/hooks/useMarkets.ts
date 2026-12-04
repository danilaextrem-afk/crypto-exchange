import { useCallback, useEffect, useRef, useState } from 'react';

import { fetchMarkets, isMarketApiError, MarketApiError } from '../services/marketApi';
import type { Coin } from '../types/market';

export type MarketsStatus = 'loading' | 'ready' | 'error';

export interface UseMarketsResult {
  readonly coins: readonly Coin[];
  /** loading — первая загрузка; ready — есть данные; error — данных нет и загрузка не удалась. */
  readonly status: MarketsStatus;
  /** true, пока обновляются уже показанные данные. */
  readonly isRefreshing: boolean;
  /** Последняя ошибка. При status = ready означает, что обновить не удалось, а на экране — прошлые данные. */
  readonly error: MarketApiError | null;
  readonly updatedAt: Date | null;
  readonly reload: () => void;
}

export function useMarkets(): UseMarketsResult {
  const [coins, setCoins] = useState<readonly Coin[]>([]);
  const [error, setError] = useState<MarketApiError | null>(null);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const controllerRef = useRef<AbortController | null>(null);

  const load = useCallback(async (): Promise<void> => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setIsLoading(true);
    try {
      const result = await fetchMarkets({ signal: controller.signal });
      if (controller.signal.aborted) return;
      setCoins(result);
      setUpdatedAt(new Date());
      setError(null);
    } catch (caught) {
      if (controller.signal.aborted) return;
      setError(isMarketApiError(caught) ? caught : new MarketApiError('network', 'Неизвестная ошибка'));
    } finally {
      if (!controller.signal.aborted) setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    return () => {
      controllerRef.current?.abort();
    };
  }, [load]);

  const reload = useCallback((): void => {
    void load();
  }, [load]);

  const hasData = coins.length > 0;
  const status: MarketsStatus = hasData ? 'ready' : isLoading ? 'loading' : error !== null ? 'error' : 'loading';

  return { coins, status, isRefreshing: isLoading && hasData, error, updatedAt, reload };
}
