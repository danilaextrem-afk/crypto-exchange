import type { Clock } from '../common/clock.ts';
import type { Logger } from '../common/logger.ts';
import type { OutboundHttp } from '../common/outbound-http.ts';

export type IncidentSeverity = 'critical' | 'warning' | 'info';

export interface IncidentNotice {
  readonly kind: string;
  readonly severity: IncidentSeverity;
  readonly message: string;
}

/**
 * Outage notices (Phase 10). Every notice is written to the log (the log is the record). If
 * INCIDENT_WEBHOOK_URL is set, it is also POSTed as JSON `{ text, kind, severity, at }`: `text` is the
 * field that Slack-compatible incoming webhooks (Slack, Mattermost, Discord's /slack endpoint, many
 * relays to Telegram) read. The same kind is not sent more often than the cooldown, so a flapping
 * dependency does not flood the channel; a failed delivery is logged and never breaks the caller.
 * Messages carry no user data: only component names, counts and durations.
 */
export class IncidentNotifier {
  private readonly http: OutboundHttp;
  private readonly url: string | undefined;
  private readonly cooldownMs: number;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly lastSent = new Map<string, number>();
  private sent = 0;
  private failed = 0;
  private suppressed = 0;

  constructor(options: { http: OutboundHttp; url: string | undefined; cooldownMs: number; clock: Clock; logger: Logger }) {
    this.http = options.http;
    this.url = options.url;
    this.cooldownMs = options.cooldownMs;
    this.clock = options.clock;
    this.logger = options.logger;
  }

  get stats(): { sent: number; failed: number; suppressed: number } {
    return { sent: this.sent, failed: this.failed, suppressed: this.suppressed };
  }

  /** Resolves when delivery finished (or was skipped). Never rejects. */
  async notify(notice: IncidentNotice): Promise<boolean> {
    const now = this.clock.now();
    const last = this.lastSent.get(notice.kind);
    // Recovery notices (info) are always delivered: the channel should hear that the problem is over.
    if (notice.severity !== 'info' && last !== undefined && now - last < this.cooldownMs) {
      this.suppressed += 1;
      return false;
    }
    this.lastSent.set(notice.kind, now);
    const log = notice.severity === 'info' ? this.logger.info : notice.severity === 'warning' ? this.logger.warn : this.logger.error;
    log.call(this.logger, `INCIDENT ${notice.kind}: ${notice.message}`, { kind: notice.kind, severity: notice.severity });
    if (this.url === undefined) return false;
    const icon = notice.severity === 'critical' ? '🔴' : notice.severity === 'warning' ? '🟠' : '🟢';
    try {
      const response = await this.http.request('POST', this.url, {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: `${icon} VeltriX ${notice.severity.toUpperCase()} · ${notice.kind}\n${notice.message}`, kind: notice.kind, severity: notice.severity, at: new Date(now).toISOString() }),
        timeoutMs: 5_000,
      });
      if (response.status >= 200 && response.status < 300) {
        this.sent += 1;
        return true;
      }
      this.failed += 1;
      this.logger.warn('Incident webhook answered with an error status', { status: response.status });
    } catch (error) {
      this.failed += 1;
      this.logger.warn('Incident webhook delivery failed', { error: error instanceof Error ? error.message : 'unknown' });
    }
    return false;
  }
}
