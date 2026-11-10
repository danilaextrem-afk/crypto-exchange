import type { Clock } from '../common/clock.ts';
import type { Logger } from '../common/logger.ts';
import type { IncidentNotice } from './incidents.ts';

export interface HealthWatcherOptions {
  readonly clock: Clock;
  readonly logger: Logger;
  readonly incidents: { notify(notice: IncidentNotice): Promise<boolean> };
  /** Throws when the database does not answer. */
  readonly dbPing: () => void;
  readonly marketStatuses: () => ReadonlyArray<{ readonly symbol: string; readonly status: string }>;
  /** Server errors (5xx) in the last minute. */
  readonly serverErrorsLastMinute: () => number;
  readonly marketDownAfterMs: number;
  readonly errorBurstPerMin: number;
}

/**
 * Looks, every tick, for what nobody notices from a single request: the database not answering,
 * market data that stays not-live for too long, a burst of 5xx. Each problem is reported once when it
 * starts (the notifier adds its own cooldown) and its end is announced. Called every 15 s by the app.
 */
export class HealthWatcher {
  private readonly o: HealthWatcherOptions;
  private marketDownSince: number | null = null;
  private marketDownReported = false;
  private dbDownReported = false;

  constructor(options: HealthWatcherOptions) {
    this.o = options;
  }

  tick(): void {
    const { clock, incidents, logger } = this.o;
    const now = clock.now();
    try {
      this.o.dbPing();
      if (this.dbDownReported) {
        this.dbDownReported = false;
        void incidents.notify({ kind: 'database', severity: 'info', message: 'The database answers again.' });
      }
    } catch (error) {
      this.dbDownReported = true;
      logger.error('Database ping failed', { error });
      void incidents.notify({ kind: 'database', severity: 'critical', message: 'The database does not answer (SELECT 1 failed).' });
    }

    const notLive = this.o.marketStatuses().filter((m) => m.status !== 'live').map((m) => m.symbol);
    if (notLive.length === 0) {
      if (this.marketDownReported) void incidents.notify({ kind: 'market-data', severity: 'info', message: 'Market data is live again for every pair.' });
      this.marketDownSince = null;
      this.marketDownReported = false;
    } else {
      this.marketDownSince ??= now;
      if (!this.marketDownReported && now - this.marketDownSince >= this.o.marketDownAfterMs) {
        this.marketDownReported = true;
        void incidents.notify({
          kind: 'market-data',
          severity: 'critical',
          message: `Market data is not live for ${notLive.join(', ')} for ${Math.round((now - this.marketDownSince) / 1000)} s. Orders are refused (503) while quotes are stale.`,
        });
      }
    }

    const errors = this.o.serverErrorsLastMinute();
    if (errors >= this.o.errorBurstPerMin) void incidents.notify({ kind: 'error-burst', severity: 'critical', message: `${errors} server errors (5xx) in the last minute.` });
  }
}
