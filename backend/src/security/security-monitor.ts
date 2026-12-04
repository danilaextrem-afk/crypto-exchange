import type { Clock } from '../common/clock.ts';
import type { Logger } from '../common/logger.ts';
import type { SecurityMonitorConfig } from '../config/config.ts';
import type { AuditLog } from './audit-log.ts';

export type SuspiciousReason = 'probe_signature' | 'many_not_found' | 'many_unauthorized' | 'many_rate_limited';

export interface RequestObservation {
  readonly ip: string;
  readonly status: number;
  readonly method: string;
  /** Raw request target (path and query) as the client sent it. */
  readonly target: string;
}

/**
 * Typical strings of vulnerability scanners and injection attempts. Matched against the decoded
 * request target. They are signs, not proofs: the monitor only RECORDS (audit trail, counters, log);
 * it never blocks, because an address can be forged or shared (mobile carriers, offices).
 */
const SIGNATURES: readonly RegExp[] = [
  /\.\.[/\\]|%2e%2e|\.\.%2f/i, // path traversal
  /\/(?:etc\/passwd|etc\/shadow|proc\/self|windows\/win\.ini)/i,
  /<\s*script|javascript:|onerror\s*=|onload\s*=/i, // XSS probes
  /\bunion\b[\s+]+(?:all[\s+]+)?select\b|\bor\b[\s+]+1\s*=\s*1|'\s*or\s*'|;\s*drop\s+table|sleep\s*\(\s*\d+\s*\)|\bwaitfor\s+delay\b/i, // SQL injection probes
  /\$\{jndi:|\$\{[a-z]+:/i, // Log4Shell-style
  /(?:^|\/)\.(?:env|git|svn|aws|ssh|htaccess|DS_Store)(?:\/|$|\?)/i, // secrets and VCS folders
  /(?:^|\/)(?:wp-admin|wp-login|wp-content|phpmyadmin|phpinfo|cgi-bin|boaform|actuator|manager\/html|\.well-known\/security\.txt\.php)/i,
  /\x00|%00/, // NUL byte
];

interface Window {
  start: number;
  notFound: number;
  unauthorized: number;
  rateLimited: number;
  /** Reasons already reported for this address (one audit entry per reason per cooldown). */
  reported: Map<SuspiciousReason, number>;
}

const MAX_ADDRESSES = 20_000;
const WINDOW_MS = 60_000;
/** One audit entry per address and reason at most this often. */
const REPORT_COOLDOWN_MS = 10 * 60_000;

/**
 * Watches the HTTP traffic for scanning and guessing (Phase 10). Per address, per minute:
 * many 404s (route scanning), many 401/403 (token or credential guessing), many 429 (a client that
 * ignores rate limits), and requests whose target carries a known attack signature.
 * Addresses live only in memory; the audit trail gets a keyed hash.
 */
export class SecurityMonitor {
  private readonly config: SecurityMonitorConfig;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly audit: AuditLog | null;
  private readonly windows = new Map<string, Window>();
  private readonly counters: Record<SuspiciousReason, number> = { probe_signature: 0, many_not_found: 0, many_unauthorized: 0, many_rate_limited: 0 };

  constructor(options: { config: SecurityMonitorConfig; clock: Clock; logger: Logger; audit?: AuditLog }) {
    this.config = options.config;
    this.clock = options.clock;
    this.logger = options.logger;
    this.audit = options.audit ?? null;
  }

  /** Detections since start, by reason (for /v1/ops/metrics). */
  snapshot(): Readonly<Record<SuspiciousReason, number>> {
    return { ...this.counters };
  }

  trackedAddresses(): number {
    return this.windows.size;
  }

  observe(observation: RequestObservation): void {
    const now = this.clock.now();
    const window = this.windowFor(observation.ip, now);
    if (hasSignature(observation.target)) this.report(observation.ip, window, 'probe_signature', now, { method: observation.method });
    if (observation.status === 404) {
      window.notFound += 1;
      if (window.notFound === this.config.notFoundPerMin) this.report(observation.ip, window, 'many_not_found', now, { count: window.notFound });
    } else if (observation.status === 401 || observation.status === 403) {
      window.unauthorized += 1;
      if (window.unauthorized === this.config.unauthorizedPerMin) this.report(observation.ip, window, 'many_unauthorized', now, { count: window.unauthorized });
    } else if (observation.status === 429) {
      window.rateLimited += 1;
      if (window.rateLimited === this.config.rateLimitedPerMin) this.report(observation.ip, window, 'many_rate_limited', now, { count: window.rateLimited });
    }
  }

  private windowFor(ip: string, now: number): Window {
    let window = this.windows.get(ip);
    if (window === undefined || now - window.start >= WINDOW_MS) {
      window = { start: now, notFound: 0, unauthorized: 0, rateLimited: 0, reported: window?.reported ?? new Map() };
    }
    // Re-insert: the first key of the map is the least recently seen address.
    this.windows.delete(ip);
    this.windows.set(ip, window);
    if (this.windows.size > MAX_ADDRESSES) {
      const oldest = this.windows.keys().next().value;
      if (oldest !== undefined) this.windows.delete(oldest);
    }
    return window;
  }

  private report(ip: string, window: Window, reason: SuspiciousReason, now: number, details: Record<string, string | number>): void {
    this.counters[reason] += 1;
    const last = window.reported.get(reason);
    if (last !== undefined && now - last < REPORT_COOLDOWN_MS) return;
    window.reported.set(reason, now);
    this.logger.warn('Suspicious traffic', { reason, ...details });
    this.audit?.record('security.suspicious', { ip, details: { reason, ...details } });
  }
}

export function hasSignature(target: string): boolean {
  let decoded = target;
  // Decode up to twice: «%252e%252e» is a classic way past a single decoding.
  for (let i = 0; i < 2; i += 1) {
    try {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    } catch {
      break;
    }
  }
  return SIGNATURES.some((pattern) => pattern.test(decoded) || pattern.test(target));
}
