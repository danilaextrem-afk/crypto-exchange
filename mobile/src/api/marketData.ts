/**
 * Freshness of the market data (CoinGecko shape) that the backend gateway /v1/cg serves to the
 * Markets, Dashboard, Asset, Converter, Alerts and Portfolio screens. When CoinGecko does not
 * answer, the gateway returns the last saved copy marked `X-VeltriX-Cache: stale` with the time it
 * was received (`X-VeltriX-Fetched-At`). All five market-data clients fetch through `marketFetch`,
 * so one place knows when the numbers on screen are an old copy; Screen shows a strip then.
 * No React Native imports: tested in Node.
 */
export interface MarketDataFreshness {
  /** true while some data on screen came from a saved copy. */
  readonly stale: boolean;
  /** Oldest time (ms) the saved copies were received from CoinGecko; null if unknown. */
  readonly dataTime: number | null;
}

interface Entry {
  readonly stale: boolean;
  readonly fetchedAt: number | null;
  readonly seenAt: number;
}

/** An endpoint not requested again for this long no longer counts (its screen is gone). */
const FORGET_AFTER_MS = 10 * 60_000;
const FRESH: MarketDataFreshness = { stale: false, dataTime: null };
const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
let current: MarketDataFreshness = FRESH;
let now: () => number = () => Date.now();

function recompute(): void {
  const at = now();
  let stale = false;
  let dataTime: number | null = null;
  for (const [key, entry] of entries) {
    if (at - entry.seenAt > FORGET_AFTER_MS) {
      entries.delete(key);
      continue;
    }
    if (!entry.stale) continue;
    stale = true;
    if (entry.fetchedAt !== null) dataTime = dataTime === null ? entry.fetchedAt : Math.min(dataTime, entry.fetchedAt);
  }
  const next = stale ? { stale, dataTime } : FRESH;
  if (next.stale === current.stale && next.dataTime === current.dataTime) return;
  current = next;
  for (const listener of listeners) listener();
}

/** Records one gateway answer. Answers without the gateway header (other hosts, test doubles) are ignored. */
export function noteMarketDataResponse(url: string, headers: { get(name: string): string | null } | undefined): void {
  if (headers === undefined || typeof headers.get !== 'function') return;
  const cache = headers.get('x-veltrix-cache');
  if (cache === null) return;
  const fetchedAt = Number(headers.get('x-veltrix-fetched-at'));
  const key = url.split('?')[0] ?? url;
  entries.set(key, { stale: cache === 'stale', fetchedAt: Number.isFinite(fetchedAt) && fetchedAt > 0 ? fetchedAt : null, seenAt: now() });
  recompute();
}

/** `fetch` for the market-data clients: the same call, plus freshness bookkeeping. */
export const marketFetch: typeof fetch = async (input, init) => {
  const response = await fetch(input, init);
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  noteMarketDataResponse(url, (response as Partial<Response> | undefined)?.headers);
  return response;
};

export function getMarketDataFreshness(): MarketDataFreshness {
  return current;
}

export function subscribeMarketDataFreshness(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Tests only. */
export function resetMarketDataFreshness(clock?: () => number): void {
  entries.clear();
  current = FRESH;
  now = clock ?? (() => Date.now());
}
