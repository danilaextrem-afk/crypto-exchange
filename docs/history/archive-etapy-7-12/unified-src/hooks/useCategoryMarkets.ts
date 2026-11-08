import { useCallback, useEffect, useState } from 'react';

import { fetchCategoryMarkets, isMarketApiError, MarketApiError } from '../services/marketApi';
import type { Coin } from '../types/market';

export type CategoryMarketsStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface UseCategoryMarketsResult {
  /** idle — категория не выбрана; loading — данных ещё нет; ready — данные есть; error — данных нет и загрузка не удалась. */
  readonly status: CategoryMarketsStatus;
  readonly coins: readonly Coin[];
  /** При status = ready означает, что обновить не удалось, а на экране прежние данные. */
  readonly error: MarketApiError | null;
  /** Когда данные получены (для подписи «обновлено в …»). */
  readonly updatedAt: Date | null;
  /** true, пока обновляются уже показанные данные. */
  readonly isRefreshing: boolean;
  readonly reload: () => void;
}

/** Запомненные ответы: возврат к уже открытой категории не создаёт запрос и бережёт лимит бесплатного API. */
const CACHE_TTL_MS = 5 * 60 * 1000;
const cache = new Map<string, { readonly savedAt: number; readonly coins: readonly Coin[] }>();

/** Пауза перед запросом: если быстро листать категории, лишние запросы не отправляются. */
const REQUEST_DELAY_MS = 250;

const NO_COINS: readonly Coin[] = [];

interface CategoryState {
  readonly key: string;
  readonly coins: readonly Coin[] | null;
  readonly savedAt: number | null;
  readonly error: MarketApiError | null;
  readonly loading: boolean;
}

const EMPTY_STATE: CategoryState = { key: '', coins: null, savedAt: null, error: null, loading: false };

/** Монеты выбранной категории. При categoryId = null запрос не отправляется. */
export function useCategoryMarkets(categoryId: string | null): UseCategoryMarketsResult {
  const key = categoryId ?? '';
  const [state, setState] = useState<CategoryState>(EMPTY_STATE);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (categoryId === null) return undefined;

    const cached = cache.get(key);
    if (cached !== undefined && Date.now() - cached.savedAt < CACHE_TTL_MS) {
      setState({ key, coins: cached.coins, savedAt: cached.savedAt, error: null, loading: false });
      return undefined;
    }

    const controller = new AbortController();
    // Пока грузится повторный запрос той же категории, прежние данные остаются на экране.
    setState((previous) => {
      const same = previous.key === key;
      return {
        key,
        coins: same ? previous.coins : null,
        savedAt: same ? previous.savedAt : null,
        error: null,
        loading: true,
      };
    });
    const timer = setTimeout(() => {
      fetchCategoryMarkets(categoryId, { signal: controller.signal })
        .then((coins) => {
          if (controller.signal.aborted) return;
          const savedAt = Date.now();
          cache.set(key, { savedAt, coins });
          setState({ key, coins, savedAt, error: null, loading: false });
        })
        .catch((caught: unknown) => {
          if (controller.signal.aborted) return;
          const error = isMarketApiError(caught) ? caught : new MarketApiError('network', 'Неизвестная ошибка');
          setState((previous) => {
            const same = previous.key === key;
            return {
              key,
              coins: same ? previous.coins : null,
              savedAt: same ? previous.savedAt : null,
              error,
              loading: false,
            };
          });
        });
    }, REQUEST_DELAY_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [categoryId, key, attempt]);

  const reload = useCallback((): void => {
    cache.delete(key);
    setAttempt((value) => value + 1);
  }, [key]);

  if (categoryId === null) {
    return { status: 'idle', coins: NO_COINS, error: null, updatedAt: null, isRefreshing: false, reload };
  }
  // Пока состояние относится к другой категории, считаем, что идёт загрузка.
  const current: CategoryState = state.key === key ? state : { ...EMPTY_STATE, key, loading: true };
  const hasData = current.coins !== null;
  let status: CategoryMarketsStatus;
  if (hasData) status = 'ready';
  else if (current.error !== null) status = 'error';
  else status = 'loading';

  return {
    status,
    coins: current.coins ?? NO_COINS,
    error: current.error,
    updatedAt: current.savedAt === null ? null : new Date(current.savedAt),
    isRefreshing: hasData && current.loading,
    reload,
  };
}
