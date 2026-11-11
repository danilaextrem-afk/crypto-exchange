/**
 * Prometheus text exposition (format 0.0.4) without a client library: the backend has no runtime
 * dependencies. Labels are bounded sets (route group, status class), never user input, so the number
 * of series cannot be grown by a client.
 */
export const LATENCY_BUCKETS_MS: readonly number[] = [5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000];

export type RouteGroup = 'health' | 'market' | 'auth' | 'demo' | 'ai' | 'ops' | 'account' | 'other';
export type StatusClass = '2xx' | '3xx' | '4xx' | '5xx';

export function routeGroup(path: string): RouteGroup {
  if (path === '/health' || path === '/ready') return 'health';
  if (path.startsWith('/v1/market/') || path.startsWith('/v1/cg/')) return 'market';
  if (path.startsWith('/v1/auth/')) return 'auth';
  if (path.startsWith('/v1/demo/') || path.startsWith('/v1/portfolio')) return 'demo';
  if (path.startsWith('/v1/ai/') || path.startsWith('/v1/support/')) return 'ai';
  if (path.startsWith('/v1/ops/')) return 'ops';
  if (path.startsWith('/v1/')) return 'account';
  return 'other';
}

export function statusClass(status: number): StatusClass {
  if (status >= 500) return '5xx';
  if (status >= 400) return '4xx';
  if (status >= 300) return '3xx';
  return '2xx';
}

interface Histogram {
  readonly buckets: number[];
  sum: number;
  count: number;
}

export interface MetricSample {
  readonly name: string;
  readonly help: string;
  readonly type: 'gauge' | 'counter';
  readonly value: number;
  readonly labels?: Readonly<Record<string, string>>;
}

export class Metrics {
  private readonly requests = new Map<string, number>();
  private readonly latency = new Map<RouteGroup, Histogram>();
  private serverErrors = 0;
  private readonly errorTimes: number[] = [];

  record(group: RouteGroup, status: number, ms: number, now: number): void {
    const key = `${group}|${statusClass(status)}`;
    this.requests.set(key, (this.requests.get(key) ?? 0) + 1);
    let histogram = this.latency.get(group);
    if (histogram === undefined) {
      histogram = { buckets: LATENCY_BUCKETS_MS.map(() => 0), sum: 0, count: 0 };
      this.latency.set(group, histogram);
    }
    LATENCY_BUCKETS_MS.forEach((bound, index) => {
      if (ms <= bound) histogram.buckets[index] = (histogram.buckets[index] ?? 0) + 1;
    });
    histogram.sum += ms;
    histogram.count += 1;
    if (status >= 500) {
      this.serverErrors += 1;
      this.errorTimes.push(now);
      if (this.errorTimes.length > 10_000) this.errorTimes.splice(0, this.errorTimes.length - 10_000);
    }
  }

  /** Server errors (5xx) in the last `windowMs`. */
  recentServerErrors(now: number, windowMs: number): number {
    let n = 0;
    for (let i = this.errorTimes.length - 1; i >= 0; i -= 1) {
      if (now - (this.errorTimes[i] ?? 0) > windowMs) break;
      n += 1;
    }
    return n;
  }

  totalServerErrors(): number {
    return this.serverErrors;
  }

  /** Mean and approximate quantile from the histogram (upper bound of the bucket that holds it). */
  quantile(group: RouteGroup, q: number): number | null {
    const histogram = this.latency.get(group);
    if (histogram === undefined || histogram.count === 0) return null;
    const target = histogram.count * q;
    for (let i = 0; i < LATENCY_BUCKETS_MS.length; i += 1) if ((histogram.buckets[i] ?? 0) >= target) return LATENCY_BUCKETS_MS[i] ?? null;
    return Infinity;
  }

  render(extra: readonly MetricSample[]): string {
    const lines: string[] = [];
    lines.push('# HELP veltrix_http_requests_total HTTP requests by route group and status class.', '# TYPE veltrix_http_requests_total counter');
    for (const [key, value] of [...this.requests.entries()].sort()) {
      const [group, cls] = key.split('|');
      lines.push(`veltrix_http_requests_total{group="${group}",status="${cls}"} ${value}`);
    }
    lines.push('# HELP veltrix_http_request_duration_ms HTTP request duration in milliseconds.', '# TYPE veltrix_http_request_duration_ms histogram');
    for (const [group, histogram] of [...this.latency.entries()].sort()) {
      LATENCY_BUCKETS_MS.forEach((bound, index) => lines.push(`veltrix_http_request_duration_ms_bucket{group="${group}",le="${bound}"} ${histogram.buckets[index] ?? 0}`));
      lines.push(`veltrix_http_request_duration_ms_bucket{group="${group}",le="+Inf"} ${histogram.count}`);
      lines.push(`veltrix_http_request_duration_ms_sum{group="${group}"} ${round(histogram.sum)}`);
      lines.push(`veltrix_http_request_duration_ms_count{group="${group}"} ${histogram.count}`);
    }
    const seen = new Set<string>();
    for (const sample of extra) {
      if (!seen.has(sample.name)) {
        seen.add(sample.name);
        lines.push(`# HELP ${sample.name} ${sample.help}`, `# TYPE ${sample.name} ${sample.type}`);
      }
      const labels = sample.labels === undefined ? '' : `{${Object.entries(sample.labels).map(([k, v]) => `${k}="${escapeLabel(v)}"`).join(',')}}`;
      lines.push(`${sample.name}${labels} ${Number.isFinite(sample.value) ? round(sample.value) : 0}`);
    }
    return `${lines.join('\n')}\n`;
  }
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}
