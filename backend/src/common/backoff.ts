export type JitterMode = 'full' | 'equal' | 'none';

export interface BackoffConfig {
  readonly baseMs: number;
  readonly maxMs: number;
  readonly jitter: JitterMode;
}

/**
 * Exponential backoff with jitter. `attempt` starts at 0.
 *  - none:  min(max, base * 2^attempt)
 *  - full:  uniform(0, cap)
 *  - equal: cap/2 + uniform(0, cap/2)   (default: never hammers, still de-synchronises clients)
 */
export function backoffDelay(attempt: number, config: BackoffConfig, random: () => number): number {
  const exponent = Math.min(Math.max(0, Math.floor(attempt)), 30);
  const cap = Math.min(config.maxMs, config.baseMs * 2 ** exponent);
  const r = Math.min(Math.max(random(), 0), 1);
  switch (config.jitter) {
    case 'none':
      return Math.floor(cap);
    case 'full':
      return Math.floor(r * cap);
    case 'equal':
      return Math.floor(cap / 2 + r * (cap / 2));
  }
}
