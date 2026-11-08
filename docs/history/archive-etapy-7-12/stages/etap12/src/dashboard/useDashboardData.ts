import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { toErrorKind } from './errors';
import { resolveFavorites } from './selectors';
import type { DashboardCoin, DashboardDataSource, DashboardErrorKind, GlobalMarketStats } from './types';

/** Больше избранных монет на дашборде не показываем: так не нужны большие запросы. */
export const MAX_FAVORITES_ON_DASHBOARD = 12;
/** Свежие данные из памяти переиспользуются при возврате на экран: лишних запросов нет. */
const CACHE_TTL_MS = 60_000;

interface DashboardSnapshot {
  readonly global: GlobalMarketStats | null;
  readonly globalAt: number | null;
  readonly coins: readonly DashboardCoin[];
  readonly coinsAt: number | null;
}

const snapshots = new WeakMap<DashboardDataSource, DashboardSnapshot>();

interface LoadState extends DashboardSnapshot {
  readonly globalError: DashboardErrorKind | null;
  readonly coinsError: DashboardErrorKind | null;
  readonly fetching: boolean;
  readonly hasLoaded: boolean;
}

const EMPTY: LoadState = {
  global: null,
  globalAt: null,
  coins: [],
  coinsAt: null,
  globalError: null,
  coinsError: null,
  fetching: false,
  hasLoaded: false,
};

function initialState(source: DashboardDataSource): LoadState {
  const snapshot = snapshots.get(source);
  if (snapshot === undefined) return EMPTY;
  return { ...EMPTY, ...snapshot, hasLoaded: true };
}

function newestAt(snapshot: DashboardSnapshot): number | null {
  const times = [snapshot.globalAt, snapshot.coinsAt].filter((time): time is number => time !== null);
  return times.length === 0 ? null : Math.max(...times);
}

export interface DashboardData {
  readonly status: 'loading' | 'ready' | 'error';
  readonly global: GlobalMarketStats | null;
  readonly globalError: DashboardErrorKind | null;
  /** true, если последнее обновление показателей не удалось и на экране более старые данные. */
  readonly globalStale: boolean;
  readonly globalAt: number | null;
  readonly coins: readonly DashboardCoin[];
  readonly coinsError: DashboardErrorKind | null;
  readonly coinsStale: boolean;
  readonly coinsAt: number | null;
  readonly favorites: readonly DashboardCoin[];
  /** id избранного, для которых нет данных (нет в топе и не нашлись/не загрузились). */
  readonly favoritesMissingIds: readonly string[];
  readonly favoritesLoading: boolean;
  readonly favoritesError: DashboardErrorKind | null;
  /** Время последнего успешного получения хоть каких-то данных. */
  readonly lastUpdatedAt: number | null;
  readonly refreshing: boolean;
  readonly refresh: () => void;
}

/**
 * Загружает данные дашборда: 2 параллельных запроса (общая статистика и топ монет),
 * затем при необходимости один запрос за избранным, которого нет в топе.
 * Ошибка одной части не стирает уже полученные данные другой части и предыдущие данные.
 */
export function useDashboardData(
  dataSource: DashboardDataSource,
  favoriteIds?: readonly string[],
): DashboardData {
  const [state, setState] = useState<LoadState>(() => initialState(dataSource));
  const stateRef = useRef<LoadState>(state);
  stateRef.current = state;
  const inFlight = useRef(false);
  const controllerRef = useRef<AbortController | null>(null);
  const [loadCount, setLoadCount] = useState(0);

  const [extra, setExtra] = useState<ReadonlyMap<string, DashboardCoin>>(() => new Map());
  const [favoritesError, setFavoritesError] = useState<DashboardErrorKind | null>(null);
  const [favoritesDoneKey, setFavoritesDoneKey] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    if (inFlight.current) return;
    const controller = new AbortController();
    controllerRef.current = controller;
    inFlight.current = true;
    setState((prev) => ({ ...prev, fetching: true }));

    const [globalResult, coinsResult] = await Promise.allSettled([
      dataSource.fetchGlobalStats(controller.signal),
      dataSource.fetchTopCoins(controller.signal),
    ]);
    if (controller.signal.aborted) return;

    inFlight.current = false;
    const now = Date.now();
    const prev = stateRef.current;
    const next: LoadState = {
      ...prev,
      fetching: false,
      hasLoaded: true,
      ...(globalResult.status === 'fulfilled'
        ? { global: globalResult.value, globalAt: now, globalError: null }
        : { globalError: toErrorKind(globalResult.reason) }),
      ...(coinsResult.status === 'fulfilled'
        ? { coins: coinsResult.value, coinsAt: now, coinsError: null }
        : { coinsError: toErrorKind(coinsResult.reason) }),
    };
    snapshots.set(dataSource, { global: next.global, globalAt: next.globalAt, coins: next.coins, coinsAt: next.coinsAt });
    setState(next);
    setLoadCount((count) => count + 1);
  }, [dataSource]);

  // Первая загрузка: пропускается, если в памяти есть свежий снимок.
  useEffect(() => {
    const snapshot = snapshots.get(dataSource);
    const at = snapshot === undefined ? null : newestAt(snapshot);
    if (at === null || Date.now() - at >= CACHE_TTL_MS) {
      void load();
    } else {
      setLoadCount((count) => count + 1);
    }
    return () => {
      controllerRef.current?.abort();
      inFlight.current = false;
    };
  }, [dataSource, load]);

  const refresh = useCallback((): void => {
    void load();
  }, [load]);

  // Избранное: что есть в топе, берём оттуда, остальное запрашиваем одним запросом.
  const wanted = useMemo(
    () => Array.from(new Set(favoriteIds ?? [])).slice(0, MAX_FAVORITES_ON_DASHBOARD),
    [favoriteIds],
  );
  const topMap = useMemo(() => new Map(state.coins.map((coin) => [coin.id, coin] as const)), [state.coins]);
  const needExtra = useMemo(() => wanted.filter((id) => !topMap.has(id)), [wanted, topMap]);
  const extraKey = `${loadCount}|${needExtra.join(',')}`;
  const canFetchExtra = typeof dataSource.fetchCoinsByIds === 'function';

  useEffect(() => {
    if (loadCount === 0 || needExtra.length === 0 || !canFetchExtra) return undefined;
    const controller = new AbortController();
    const fetchByIds = dataSource.fetchCoinsByIds;
    if (fetchByIds === undefined) return undefined;
    fetchByIds
      .call(dataSource, needExtra, controller.signal)
      .then((found) => {
        if (controller.signal.aborted) return;
        setExtra((prev) => {
          const merged = new Map(prev);
          for (const coin of found) merged.set(coin.id, coin);
          return merged;
        });
        setFavoritesError(null);
        setFavoritesDoneKey(extraKey);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setFavoritesError(toErrorKind(error));
        setFavoritesDoneKey(extraKey);
      });
    return () => controller.abort();
    // extraKey включает loadCount и список id, этого достаточно для перезапроса.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [extraKey, canFetchExtra, dataSource]);

  const known = useMemo(() => {
    const merged = new Map<string, DashboardCoin>(extra);
    for (const [id, coin] of topMap) merged.set(id, coin);
    return merged;
  }, [extra, topMap]);
  const resolved = useMemo(() => resolveFavorites(wanted, known), [wanted, known]);

  const favoritesLoading =
    state.hasLoaded && needExtra.length > 0 && canFetchExtra && favoritesDoneKey !== extraKey;
  const favoritesMissingIds = favoritesLoading ? [] : resolved.missingIds;

  const hasAnyData = state.global !== null || state.coinsAt !== null;
  const status: DashboardData['status'] = !state.hasLoaded
    ? 'loading'
    : hasAnyData
      ? 'ready'
      : 'error';

  return {
    status,
    global: state.global,
    globalError: state.globalError,
    globalStale: state.globalError !== null && state.global !== null,
    globalAt: state.globalAt,
    coins: state.coins,
    coinsError: state.coinsError,
    coinsStale: state.coinsError !== null && state.coinsAt !== null,
    coinsAt: state.coinsAt,
    favorites: resolved.coins,
    favoritesMissingIds,
    favoritesLoading,
    favoritesError,
    lastUpdatedAt: newestAt(state),
    refreshing: state.fetching,
    refresh,
  };
}
