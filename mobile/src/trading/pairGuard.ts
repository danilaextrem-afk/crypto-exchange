/**
 * Guards against stale data after the pair or timeframe changes. Pure (no React), tested in Node.
 *
 * Every piece of remote data is stored WITH the key it was requested for (e.g. "BTCUSDT:1h") and the
 * token of the request that produced it. Reading it back for a different key yields nothing, so the
 * screen shows a loading state instead of the previous pair's numbers; a response or an error that
 * arrives for a key/token that is no longer current is dropped.
 */
export interface RemoteState<T, E> {
  /** Key the state belongs to; data/error are only ever those of this key. */
  readonly key: string;
  /** Token of the latest request started for `key`. */
  readonly token: number;
  readonly data: T | null;
  readonly error: E | null;
  readonly loading: boolean;
  readonly refreshing: boolean;
}

export type RemoteAction<T, E> =
  | { type: 'start'; key: string; token: number; initial: boolean }
  | { type: 'success'; key: string; token: number; data: T }
  | { type: 'failure'; key: string; token: number; error: E }
  | { type: 'set'; key: string; data: T };

export function initialRemote<T, E>(key: string): RemoteState<T, E> {
  return { key, token: 0, data: null, error: null, loading: true, refreshing: false };
}

export function remoteReducer<T, E>(state: RemoteState<T, E>, action: RemoteAction<T, E>): RemoteState<T, E> {
  switch (action.type) {
    case 'start':
      // A new key throws the old data AND the old error away; a refresh of the same key keeps the data.
      if (action.key !== state.key) return { key: action.key, token: action.token, data: null, error: null, loading: true, refreshing: false };
      return { ...state, token: action.token, loading: action.initial ? true : state.loading, refreshing: action.initial ? false : true };
    case 'success':
      if (action.key !== state.key || action.token !== state.token) return state;
      return { ...state, data: action.data, error: null, loading: false, refreshing: false };
    case 'failure':
      if (action.key !== state.key || action.token !== state.token) return state;
      return { ...state, error: action.error, loading: false, refreshing: false };
    case 'set':
      return action.key === state.key ? { ...state, data: action.data } : state;
  }
}

/** What a component may show for `key`: nothing from another key. */
export function remoteFor<T, E>(state: RemoteState<T, E>, key: string): { data: T | null; error: E | null; loading: boolean; refreshing: boolean } {
  if (state.key !== key) return { data: null, error: null, loading: true, refreshing: false };
  return { data: state.data, error: state.error, loading: state.loading, refreshing: state.refreshing };
}

/** Monotonic request tokens: only the newest request of a gate may deliver its result. */
export class RequestGate {
  private latest = 0;
  next(): number {
    this.latest += 1;
    return this.latest;
  }
  isCurrent(token: number): boolean {
    return token === this.latest;
  }
  /** Invalidates every request in flight (unmount, subscription change). */
  invalidate(): void {
    this.latest += 1;
  }
}

/** A live message carrying its own symbol (quote / book) belongs to the pair on screen only if it matches. */
export function symbolMatches(inner: { symbol: string } | null | undefined, symbol: string | null): boolean {
  return inner === null || inner === undefined ? true : symbol !== null && inner.symbol === symbol;
}

/** Keeps a value together with the key it was produced for. */
export interface Keyed<T> {
  readonly key: string | null;
  readonly value: T;
}
export function pickKeyed<T>(entry: Keyed<T>, key: string | null, fallback: T): T {
  return entry.key === key ? entry.value : fallback;
}
