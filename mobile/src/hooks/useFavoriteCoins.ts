import { useCallback, useEffect, useMemo, useState } from 'react';

import { useFavorites } from '../providers/FavoritesProvider';
import { useMarketData } from '../providers/MarketsProvider';
import { fetchCoinsByIds, isMarketApiError, MarketApiError } from '../services/marketApi';
import type { Coin } from '../types/market';
import {
  deriveFavoritesStatus,
  FavoriteCoinsStatus,
  findMissingIds,
  pickFavoriteCoins,
} from '../utils/favoriteCoins';

export type { FavoriteCoinsStatus } from '../utils/favoriteCoins';

export interface UseFavoriteCoinsResult {
  /** Избранные монеты в порядке добавления, с ценами из источника данных. */
  readonly coins: readonly Coin[];
  readonly status: FavoriteCoinsStatus;
  readonly isRefreshing: boolean;
  /** При status = error — причина; при ready — причина того, что часть монет не обновилась. */
  readonly error: MarketApiError | null;
  /** Сколько избранных монет не удалось получить. */
  readonly unavailableCount: number;
  readonly reload: () => void;
}

interface ExtraState {
  readonly key: string;
  readonly coins: readonly Coin[];
  readonly error: MarketApiError | null;
  readonly loading: boolean;
}

const NO_EXTRA: ExtraState = { key: '', coins: [], error: null, loading: false };

/**
 * Данные избранного берутся из общего списка рынка, который уже загружен одним запросом.
 * Только если какой-то избранной монеты в нём нет (например, она вышла из топ-100), ВСЕ недостающие
 * загружаются ОДНИМ дополнительным запросом (fetchCoinsByIds), а не по запросу на монету.
 */
export function useFavoriteCoins(enabled = true): UseFavoriteCoinsResult {
  const { favoriteIds, isLoaded } = useFavorites();
  const market = useMarketData();
  const [extra, setExtra] = useState<ExtraState>(NO_EXTRA);
  const [attempt, setAttempt] = useState(0);

  const marketById = useMemo(() => new Map(market.coins.map((coin) => [coin.id, coin] as const)), [market.coins]);

  // Пока список рынка не загружен, недостающих монет не считаем: сначала нужно знать, что в нём есть.
  const missingKey = useMemo(
    () => (enabled && market.status === 'ready' ? findMissingIds(favoriteIds, marketById).join(',') : ''),
    [enabled, market.status, favoriteIds, marketById],
  );

  useEffect(() => {
    if (missingKey === '') {
      setExtra(NO_EXTRA);
      return undefined;
    }
    const controller = new AbortController();
    setExtra((previous) => ({ ...previous, key: missingKey, error: null, loading: true }));
    fetchCoinsByIds(missingKey.split(','), { signal: controller.signal })
      .then((coins) => {
        if (!controller.signal.aborted) setExtra({ key: missingKey, coins, error: null, loading: false });
      })
      .catch((caught: unknown) => {
        if (controller.signal.aborted) return;
        const error = isMarketApiError(caught) ? caught : new MarketApiError('network', 'Неизвестная ошибка');
        setExtra({ key: missingKey, coins: [], error, loading: false });
      });
    return () => controller.abort();
  }, [missingKey, attempt]);

  const reloadMarket = market.reload;
  const reload = useCallback((): void => {
    reloadMarket();
    setAttempt((value) => value + 1);
  }, [reloadMarket]);

  const extraCurrent = extra.key === missingKey ? extra : NO_EXTRA;
  const extraLoading = missingKey !== '' && (extra.key !== missingKey || extra.loading);

  const coins = useMemo(
    () => pickFavoriteCoins(favoriteIds, marketById, new Map(extraCurrent.coins.map((coin) => [coin.id, coin] as const))),
    [favoriteIds, marketById, extraCurrent],
  );

  const status = deriveFavoritesStatus({
    isLoaded,
    favoriteCount: favoriteIds.length,
    marketStatus: market.status,
    shownCount: coins.length,
    extraLoading,
    extraFailed: extraCurrent.error !== null,
  });

  const error = market.status === 'error' ? market.error : extraCurrent.error;
  const unavailableCount = status === 'ready' && !extraLoading ? favoriteIds.length - coins.length : 0;

  return {
    coins,
    status,
    isRefreshing: market.isRefreshing || (extraLoading && coins.length > 0),
    error,
    unavailableCount,
    reload,
  };
}
