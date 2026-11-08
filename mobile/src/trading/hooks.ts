import { useCallback, useEffect, useRef, useState } from 'react';

import { ApiError } from '../api/client';
import { INITIAL_BOOK, INITIAL_QUOTE } from '../api/marketStream';
import type { BookState, QuoteState } from '../api/marketStream';
import { marketStream } from '../api/runtime';

/** Live quote of one pair from the shared WebSocket. */
export function useLiveQuote(symbol: string | null): QuoteState {
  const [state, setState] = useState<QuoteState>(INITIAL_QUOTE);
  useEffect(() => {
    if (symbol === null || marketStream === null) {
      setState(INITIAL_QUOTE);
      return;
    }
    return marketStream.watchQuote(symbol, setState);
  }, [symbol]);
  return state;
}

export function useLiveBook(symbol: string | null, depth: number): BookState {
  const [state, setState] = useState<BookState>(INITIAL_BOOK);
  useEffect(() => {
    if (symbol === null || marketStream === null) {
      setState(INITIAL_BOOK);
      return;
    }
    return marketStream.watchBook(symbol, depth, setState);
  }, [symbol, depth]);
  return state;
}

/** Re-renders every `intervalMs` (for "updated N s ago"). */
export function useNow(intervalMs = 1_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

export interface Remote<T> {
  readonly data: T | null;
  readonly error: ApiError | null;
  readonly loading: boolean;
  readonly refreshing: boolean;
  reload(): Promise<void>;
  setData(next: T): void;
}

/** Loading / error / pull-to-refresh state of one API call. Old data stays visible while reloading. */
export function useRemote<T>(load: () => Promise<T>, deps: readonly unknown[]): Remote<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const mounted = useRef(true);
  const generation = useRef(0);
  // Callers pass `deps` like they would to useEffect; eslint.config.js lists useRemote in the
  // react-hooks `additionalHooks`, so every call site's dependency list is checked.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const loader = useCallback(load, deps);

  const run = useCallback(
    async (initial: boolean) => {
      const id = ++generation.current;
      if (initial) setLoading(true);
      else setRefreshing(true);
      try {
        let next: T;
        try {
          next = await loader();
        } catch (first) {
          // Mobile networks drop briefly (tunnel, server restart): one quiet retry before showing an error.
          if (!(first instanceof ApiError) || !first.isOffline || !mounted.current) throw first;
          await new Promise((resolve) => setTimeout(resolve, 1_500));
          if (!mounted.current || id !== generation.current) return;
          next = await loader();
        }
        if (mounted.current && id === generation.current) {
          setData(next);
          setError(null);
        }
      } catch (e) {
        if (mounted.current && id === generation.current) setError(e instanceof ApiError ? e : new ApiError('BAD_RESPONSE', 'Unexpected error', 0));
      } finally {
        if (mounted.current && id === generation.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [loader],
  );

  useEffect(() => {
    mounted.current = true;
    void run(true);
    return () => {
      mounted.current = false;
    };
  }, [run]);

  // Stable identity: screens pass `reload` to useFocusEffect / effect dependencies. A new function
  // on every render would re-run those effects after each render and turn into a request loop.
  const reload = useCallback(() => run(false), [run]);
  return { data, error, loading, refreshing, reload, setData };
}

/** Human label + dot state for a live feed. */
export function feedLabel(state: { status: string; reason: string | null }): { dot: 'live' | 'stale' | 'offline'; label: string } {
  if (state.status === 'live') return { dot: 'live', label: 'LIVE' };
  if (state.status === 'connecting') return { dot: 'stale', label: 'Подключение' };
  if (state.status === 'reconnecting') return { dot: 'offline', label: 'Нет связи' };
  if (state.reason === 'STALE' || state.reason === 'CLIENT_TIMEOUT') return { dot: 'stale', label: 'Данные устарели' };
  return { dot: 'offline', label: 'Нет данных' };
}
