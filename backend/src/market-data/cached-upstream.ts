import type { Clock } from '../common/clock.ts';

/**
 * Cache in front of a public upstream endpoint (Bybit REST), shared by candles, 24h statistics and
 * recent trades:
 *  - a fresh copy is reused for `freshMs`;
 *  - concurrent callers of the same key share ONE upstream request;
 *  - when the upstream fails, the last good copy is returned marked stale for up to `maxStaleMs`;
 *    after that (or with no copy at all) the error is rethrown to the caller.
 * Failed responses are never cached.
 */
export interface CachedValue<T> {
  readonly value: T;
  readonly fetchedAt: number;
  readonly stale: boolean;
}

export class CachedUpstream<T> {
  private readonly cache = new Map<string, { value: T; fetchedAt: number }>();
  private readonly inflight = new Map<string, Promise<{ value: T; fetchedAt: number }>>();
  private readonly clock: Clock;
  private readonly maxStaleMs: number;
  /** Bounded so that a flood of distinct keys can not grow memory (keys are validated pairs anyway). */
  private readonly maxKeys: number;

  constructor(options: { clock: Clock; maxStaleMs: number; maxKeys?: number }) {
    this.clock = options.clock;
    this.maxStaleMs = options.maxStaleMs;
    this.maxKeys = options.maxKeys ?? 256;
  }

  /** The last good copy without any request (null if none). For context that must not wait. */
  peek(key: string): { value: T; fetchedAt: number } | null {
    return this.cache.get(key) ?? null;
  }

  async get(key: string, freshMs: number, load: () => Promise<T>, onError?: (error: unknown) => void): Promise<CachedValue<T>> {
    const now = this.clock.now();
    const cached = this.cache.get(key);
    if (cached !== undefined && now - cached.fetchedAt < freshMs) return { ...cached, stale: false };
    try {
      const entry = await this.shared(key, load);
      return { ...entry, stale: false };
    } catch (error) {
      onError?.(error);
      if (cached !== undefined && now - cached.fetchedAt <= this.maxStaleMs) return { ...cached, stale: true };
      throw error;
    }
  }

  private shared(key: string, load: () => Promise<T>): Promise<{ value: T; fetchedAt: number }> {
    const running = this.inflight.get(key);
    if (running !== undefined) return running;
    const promise = load()
      .then((value) => {
        const entry = { value, fetchedAt: this.clock.now() };
        if (!this.cache.has(key) && this.cache.size >= this.maxKeys) {
          const oldest = this.cache.keys().next().value;
          if (oldest !== undefined) this.cache.delete(oldest);
        }
        this.cache.set(key, entry);
        return entry;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, promise);
    return promise;
  }
}
