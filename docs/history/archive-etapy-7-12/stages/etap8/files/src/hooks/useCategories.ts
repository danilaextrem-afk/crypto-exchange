import { useCallback, useEffect, useMemo, useState } from 'react';

import { fetchCategoriesList, isMarketApiError, MarketApiError } from '../services/marketApi';
import type { CoinCategory } from '../types/market';
import { resolveCategories, ResolvedCategories } from '../utils/categories';

export type CategoriesStatus = 'loading' | 'ready' | 'error';

export interface UseCategoriesResult {
  readonly status: CategoriesStatus;
  /** Категории из официального списка CoinGecko; null, пока список не загружен. */
  readonly resolved: ResolvedCategories | null;
  readonly error: MarketApiError | null;
  readonly reload: () => void;
}

/** Список категорий меняется редко, поэтому запоминаем его на сутки: один запрос за сеанс работы. */
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
let cache: { readonly savedAt: number; readonly list: readonly CoinCategory[] } | null = null;

function readFreshCache(): readonly CoinCategory[] | null {
  return cache !== null && Date.now() - cache.savedAt < CACHE_TTL_MS ? cache.list : null;
}

/** Загружает официальный список категорий и сопоставляет с ним категории приложения. */
export function useCategories(): UseCategoriesResult {
  const [list, setList] = useState<readonly CoinCategory[] | null>(readFreshCache);
  const [error, setError] = useState<MarketApiError | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (list !== null) return undefined;
    const controller = new AbortController();
    setError(null);
    fetchCategoriesList({ signal: controller.signal })
      .then((loaded) => {
        if (controller.signal.aborted) return;
        cache = { savedAt: Date.now(), list: loaded };
        setList(loaded);
      })
      .catch((caught: unknown) => {
        if (controller.signal.aborted) return;
        setError(isMarketApiError(caught) ? caught : new MarketApiError('network', 'Неизвестная ошибка'));
      });
    return () => controller.abort();
    // list намеренно не в зависимостях: запрос нужен только пока списка нет, а повтор запускает attempt.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt]);

  const reload = useCallback((): void => {
    cache = null;
    setList(null);
    setAttempt((value) => value + 1);
  }, []);

  const resolved = useMemo(() => (list === null ? null : resolveCategories(list)), [list]);
  const status: CategoriesStatus = list !== null ? 'ready' : error !== null ? 'error' : 'loading';
  return { status, resolved, error, reload };
}
