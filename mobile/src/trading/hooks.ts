import { useCallback, useEffect, useReducer, useRef, useState } from 'react';

import { ApiError } from '../api/client';
import { INITIAL_BOOK, INITIAL_QUOTE } from '../api/marketStream';
import type { BookState, QuoteState } from '../api/marketStream';
import { marketStream } from '../api/runtime';
import { initialRemote, pickKeyed, remoteFor, remoteReducer, RequestGate, symbolMatches } from './pairGuard';
import type { Keyed } from './pairGuard';

/**
 * Live quote of one pair from the shared WebSocket. The state is stored with the symbol it arrived
 * for: after a switch the previous pair's quote is never returned (the initial "connecting" state
 * is), and a late message whose own symbol differs is dropped.
 */
export function useLiveQuote(symbol: string | null): QuoteState {
  const [entry, setEntry] = useState<Keyed<QuoteState>>({ key: null, value: INITIAL_QUOTE });
  useEffect(() => {
    if (symbol === null || marketStream === null) {
      setEntry({ key: null, value: INITIAL_QUOTE });
      return;
    }
    setEntry({ key: symbol, value: INITIAL_QUOTE });
    return marketStream.watchQuote(symbol, (state) => {
      if (symbolMatches(state.quote, symbol)) setEntry({ key: symbol, value: state });
    });
  }, [symbol]);
  return pickKeyed(entry, symbol, INITIAL_QUOTE);
}

export function useLiveBook(symbol: string | null, depth: number): BookState {
  const key = symbol === null ? null : `${symbol}:${depth}`;
  const [entry, setEntry] = useState<Keyed<BookState>>({ key: null, value: INITIAL_BOOK });
  useEffect(() => {
    if (symbol === null || marketStream === null) {
      setEntry({ key: null, value: INITIAL_BOOK });
      return;
    }
    const mine = `${symbol}:${depth}`;
    setEntry({ key: mine, value: INITIAL_BOOK });
    return marketStream.watchBook(symbol, depth, (state) => {
      if (symbolMatches(state.book, symbol)) setEntry({ key: mine, value: state });
    });
  }, [symbol, depth]);
  return pickKeyed(entry, key, INITIAL_BOOK);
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

/**
 * Loading / error / pull-to-refresh state of one API call. Old data stays visible while reloading the
 * SAME `key`; when `key` changes (another pair or timeframe) data and error are dropped at once and
 * `loading` is true, and any response still in flight for the old key is ignored.
 * Without a key the behaviour is the plain one: data of the previous deps stays until the new arrives.
 */
export function useRemote<T>(load: () => Promise<T>, deps: readonly unknown[], key = ''): Remote<T> {
  const [state, dispatch] = useReducer(remoteReducer<T, ApiError>, initialRemote<T, ApiError>(key));
  const mounted = useRef(true);
  const gate = useRef(new RequestGate());
  const keyRef = useRef(key);
  keyRef.current = key;
  // Callers pass `deps` like they would to useEffect; eslint.config.js lists useRemote in the
  // react-hooks `additionalHooks`, so every call site's dependency list is checked.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const loader = useCallback(load, deps);

  const run = useCallback(
    async (initial: boolean) => {
      const token = gate.current.next();
      const forKey = keyRef.current;
      const live = () => mounted.current && gate.current.isCurrent(token);
      dispatch({ type: 'start', key: forKey, token, initial });
      try {
        let next: T;
        try {
          next = await loader();
        } catch (first) {
          // Mobile networks drop briefly (tunnel, server restart): one quiet retry before showing an error.
          if (!(first instanceof ApiError) || !first.isOffline || !live()) throw first;
          await new Promise((resolve) => setTimeout(resolve, 1_500));
          if (!live()) return;
          next = await loader();
        }
        if (live()) dispatch({ type: 'success', key: forKey, token, data: next });
      } catch (e) {
        if (live()) dispatch({ type: 'failure', key: forKey, token, error: e instanceof ApiError ? e : new ApiError('BAD_RESPONSE', 'Unexpected error', 0) });
      }
    },
    [loader],
  );

  useEffect(() => {
    mounted.current = true;
    void run(true);
    return () => {
      mounted.current = false;
      gate.current.invalidate();
    };
  }, [run]);

  // Stable identity: screens pass `reload` to useFocusEffect / effect dependencies. A new function
  // on every render would re-run those effects after each render and turn into a request loop.
  const reload = useCallback(() => run(false), [run]);
  const setData = useCallback((next: T) => dispatch({ type: 'set', key: keyRef.current, data: next }), []);
  const shown = remoteFor(state, key);
  return { data: shown.data, error: shown.error, loading: shown.loading, refreshing: shown.refreshing, reload, setData };
}

/** Human label + dot state for a live feed. */
export function feedLabel(state: { status: string; reason: string | null }): { dot: 'live' | 'stale' | 'offline'; label: string } {
  if (state.status === 'live') return { dot: 'live', label: 'LIVE' };
  if (state.status === 'connecting') return { dot: 'stale', label: 'Подключение' };
  if (state.status === 'reconnecting') return { dot: 'offline', label: 'Нет связи' };
  if (state.reason === 'STALE' || state.reason === 'CLIENT_TIMEOUT') return { dot: 'stale', label: 'Данные устарели' };
  return { dot: 'offline', label: 'Нет данных' };
}
