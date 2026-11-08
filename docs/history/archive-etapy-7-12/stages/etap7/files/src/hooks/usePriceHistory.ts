import { useCallback, useEffect, useState } from 'react';

import { fetchPriceHistory, isMarketApiError, MarketApiError } from '../services/marketApi';
import type { ChartPeriod, PricePoint } from '../types/market';

export type PriceHistoryStatus = 'loading' | 'ready' | 'error';

export interface UsePriceHistoryResult {
  readonly status: PriceHistoryStatus;
  readonly points: readonly PricePoint[];
  readonly error: MarketApiError | null;
  readonly reload: () => void;
}

/** Запомненные ответы: возврат к уже открытому периоду не создаёт новый запрос и бережёт лимит бесплатного API. */
const CACHE_TTL_MS = 5 * 60 * 1000;
/**
 * Короткая пауза перед запросом: если пользователь быстро листает периоды, лишние запросы не отправляются.
 * Бесплатный CoinGecko считает каждый отправленный запрос, даже отменённый.
 */
const REQUEST_DELAY_MS = 300;
const cache = new Map<string, { readonly savedAt: number; readonly points: readonly PricePoint[] }>();

interface HistoryState {
  readonly key: string;
  readonly points: readonly PricePoint[] | null;
  readonly error: MarketApiError | null;
}

const EMPTY_POINTS: readonly PricePoint[] = [];

/** История цены монеты за период. При coinId = null запрос не отправляется. */
export function usePriceHistory(coinId: string | null, period: ChartPeriod): UsePriceHistoryResult {
  const key = `${coinId ?? ''}:${period}`;
  const [state, setState] = useState<HistoryState>({ key: '', points: null, error: null });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (coinId === null) return undefined;

    const cached = cache.get(key);
    if (cached !== undefined && Date.now() - cached.savedAt < CACHE_TTL_MS) {
      setState({ key, points: cached.points, error: null });
      return undefined;
    }

    const controller = new AbortController();
    setState({ key, points: null, error: null });
    const timer = setTimeout(() => {
      fetchPriceHistory(coinId, period, { signal: controller.signal })
        .then((points) => {
          if (controller.signal.aborted) return;
          cache.set(key, { savedAt: Date.now(), points });
          setState({ key, points, error: null });
        })
        .catch((caught: unknown) => {
          if (controller.signal.aborted) return;
          const error = isMarketApiError(caught) ? caught : new MarketApiError('network', 'Неизвестная ошибка');
          setState({ key, points: null, error });
        });
    }, REQUEST_DELAY_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [coinId, period, key, attempt]);

  const reload = useCallback((): void => {
    cache.delete(key);
    setAttempt((value) => value + 1);
  }, [key]);

  // Пока состояние относится к другому периоду, считаем, что идёт загрузка.
  const current: HistoryState = state.key === key ? state : { key, points: null, error: null };
  const status: PriceHistoryStatus = current.points !== null ? 'ready' : current.error !== null ? 'error' : 'loading';

  return { status, points: current.points ?? EMPTY_POINTS, error: current.error, reload };
}
