import type { Clock } from '../common/clock.ts';
import type { Logger } from '../common/logger.ts';
import type { MarketIntelligence, PairIntelligence } from '../contracts/api-types.ts';
import type { Database } from '../db/database.ts';
import type { NotificationsService } from '../notifications/notifications-service.ts';

/**
 * Phase 11: «sharp market move» notifications. Every CHECK_MS the server looks at the VeltriX pairs
 * (the same figures as GET /v1/market/intelligence) and, for users who turned on `notifyMarketMoves`,
 * creates ONE notification per pair and direction when:
 *   - the price moved at least MOVE_PERCENT within the last hour, or
 *   - the last closed hour moved at least 3 σ (the «price_move» anomaly).
 * The same pair and direction is not repeated for COOLDOWN_MS. Stale data never notifies.
 */
export const CHECK_MS = 5 * 60_000;
export const MOVE_PERCENT = 3;
export const COOLDOWN_MS = 2 * 60 * 60_000;

export interface SharpMove {
  readonly symbol: string;
  readonly direction: 'up' | 'down';
  readonly text: string;
}

/** The sharp moves in one intelligence snapshot (pure). */
export function sharpMoves(pairs: readonly PairIntelligence[]): SharpMove[] {
  const out: SharpMove[] = [];
  for (const p of pairs) {
    if (p.stale) continue;
    const move = p.move1hPercent === null ? null : Number(p.move1hPercent);
    const anomaly = p.anomalies.find((a) => a.kind === 'price_move');
    if (move !== null && Math.abs(move) >= MOVE_PERCENT) {
      const direction = move > 0 ? 'up' : 'down';
      out.push({ symbol: p.symbol, direction, text: `${p.symbol}: ${move > 0 ? '+' : ''}${p.move1hPercent}% за последний час (цена биржи ${p.lastPrice ?? '—'}).` });
    } else if (anomaly !== undefined && anomaly.direction !== null) {
      out.push({ symbol: p.symbol, direction: anomaly.direction, text: `${p.symbol}: ${anomaly.text}` });
    }
  }
  return out;
}

export class MarketMoveWatcher {
  private readonly options: { db: Database; notifications: NotificationsService; clock: Clock; logger: Logger; load: () => Promise<MarketIntelligence> };
  private readonly sent = new Map<string, number>();
  private timer: unknown = null;
  private running: Promise<void> | null = null;

  constructor(options: { db: Database; notifications: NotificationsService; clock: Clock; logger: Logger; load: () => Promise<MarketIntelligence> }) {
    this.options = options;
  }

  start(): void {
    if (this.timer !== null) return;
    this.timer = this.options.clock.setInterval(() => void this.runOnce(), CHECK_MS);
  }

  stop(): void {
    if (this.timer !== null) this.options.clock.clearInterval(this.timer);
    this.timer = null;
  }

  /** One check; returns how many notifications were created. */
  async runOnce(): Promise<number> {
    if (this.running !== null) {
      await this.running;
      return 0;
    }
    let created = 0;
    this.running = (async () => {
      const { db, notifications, clock, logger } = this.options;
      try {
        const moves = sharpMoves((await this.options.load()).pairs);
        if (moves.length === 0) return;
        const users = db.all<{ user_id: string }>("SELECT user_id FROM user_settings WHERE json_extract(data, '$.notifyMarketMoves') = 1").map((r) => r.user_id);
        const now = clock.now();
        for (const move of moves) {
          const key = `${move.symbol}:${move.direction}`;
          if (now - (this.sent.get(key) ?? -Infinity) < COOLDOWN_MS) continue;
          this.sent.set(key, now);
          for (const userId of users) {
            notifications.create(userId, { kind: 'price_alert', title: `Резкое движение: ${move.symbol} ${move.direction === 'up' ? '▲' : '▼'}`, body: `${move.text} Это наблюдение, не прогноз и не совет.`, data: { symbol: move.symbol } });
            created += 1;
          }
        }
        if (created > 0) logger.info('Market move notifications', { moves: moves.length, created });
      } catch (error) {
        logger.warn('Market move check failed', { error: error instanceof Error ? error.message : String(error) });
      }
    })();
    await this.running;
    this.running = null;
    return created;
  }
}
