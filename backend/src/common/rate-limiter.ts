export interface RateLimiterOptions {
  /** Burst size (bucket capacity). */
  readonly capacity: number;
  /** Tokens added per second. */
  readonly refillPerSec: number;
  /** Upper bound on tracked keys; the least recently used key is evicted first (memory safety). */
  readonly maxKeys: number;
  readonly now: () => number;
}

export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly retryAfterMs: number;
}

/** In-memory token bucket per key. */
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; updatedAt: number }>();
  private readonly options: RateLimiterOptions;

  constructor(options: RateLimiterOptions) {
    this.options = options;
  }

  take(key: string, cost = 1): RateLimitDecision {
    const { capacity, refillPerSec, maxKeys, now } = this.options;
    const t = now();
    let bucket = this.buckets.get(key);
    if (bucket === undefined) {
      if (this.buckets.size >= maxKeys) {
        const oldest = this.buckets.keys().next();
        if (!oldest.done) this.buckets.delete(oldest.value);
      }
      bucket = { tokens: capacity, updatedAt: t };
    } else {
      this.buckets.delete(key); // re-inserted below to keep LRU order
      const elapsedSec = Math.max(0, t - bucket.updatedAt) / 1000;
      bucket = { tokens: Math.min(capacity, bucket.tokens + elapsedSec * refillPerSec), updatedAt: t };
    }
    let decision: RateLimitDecision;
    if (bucket.tokens >= cost) {
      bucket.tokens -= cost;
      decision = { allowed: true, remaining: Math.floor(bucket.tokens), retryAfterMs: 0 };
    } else {
      const missing = cost - bucket.tokens;
      const retryAfterMs = refillPerSec > 0 ? Math.ceil((missing / refillPerSec) * 1000) : 60_000;
      decision = { allowed: false, remaining: 0, retryAfterMs };
    }
    this.buckets.set(key, bucket);
    return decision;
  }

  get trackedKeys(): number {
    return this.buckets.size;
  }
}
