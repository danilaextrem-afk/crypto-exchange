import { randomUUID } from 'node:crypto';
import type { Clock } from '../common/clock.ts';
import { Decimal } from '../common/decimal.ts';
import { AppError, ErrorCodes } from '../common/errors.ts';
import type { Logger } from '../common/logger.ts';
import { formatAmountRu } from '../common/text-format.ts';
import { plainDecimalFromNumber } from '../common/validate.ts';
import type { AlertsConfig } from '../config/config.ts';
import type { AlertCondition, PriceAlertView } from '../contracts/api-types.ts';
import type { Database } from '../db/database.ts';
import type { CoinGeckoGateway } from '../market-data/coingecko-gateway.ts';
import type { NotificationsService } from '../notifications/notifications-service.ts';

/**
 * Server-side price alerts. Same rules as the stage 11 on-device version, so behaviour does not
 * change for users, but checks now run on the server and keep working while the app is closed:
 *  - waiting + condition met (above: price >= target, below: price <= target) -> triggered,
 *    one notification;
 *  - triggered + price moved back by more than REARM_MARGIN -> waiting again (can fire again);
 *  - disabled alerts and coins without a price are left alone.
 * Prices come from CoinGecko through the gateway (shared cache). No price, no evaluation.
 */
export const REARM_MARGIN = Decimal.parse('0.005');

interface Row {
  id: string;
  user_id: string;
  coin_id: string;
  coin_symbol: string;
  coin_name: string;
  coin_image: string | null;
  condition: string;
  target_price: string;
  currency: string;
  enabled: number;
  status: string;
  created_at: number;
  updated_at: number;
  triggered_at: number | null;
  triggered_price: string | null;
  last_price: string | null;
  last_checked_at: number | null;
  change_percent: string | null;
  base_price: string | null;
}

export interface AlertInput {
  readonly coinId: string;
  readonly symbol: string;
  readonly name: string;
  readonly image: string | null;
  readonly currency: string;
  readonly condition: AlertCondition;
  readonly targetPrice: Decimal;
  /** Phase 11: set for «change by N %» alerts. */
  readonly changePercent?: Decimal;
  readonly basePrice?: Decimal;
}

function toView(row: Row): PriceAlertView {
  return {
    id: row.id,
    coinId: row.coin_id,
    symbol: row.coin_symbol,
    name: row.coin_name,
    image: row.coin_image,
    currency: row.currency,
    condition: row.condition as AlertCondition,
    targetPrice: row.target_price,
    changePercent: row.change_percent ?? null,
    basePrice: row.base_price ?? null,
    enabled: Number(row.enabled) === 1,
    status: row.status === 'triggered' ? 'triggered' : 'waiting',
    triggeredAt: row.triggered_at === null ? null : Number(row.triggered_at),
    triggeredPrice: row.triggered_price,
    lastPrice: row.last_price,
    lastCheckedAt: row.last_checked_at === null ? null : Number(row.last_checked_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function conditionMet(condition: AlertCondition, target: Decimal, price: Decimal): boolean {
  return condition === 'above' ? price.gte(target) : price.lte(target);
}

export function shouldRearm(condition: AlertCondition, target: Decimal, price: Decimal): boolean {
  return condition === 'above' ? price.lt(target.sub(target.mul(REARM_MARGIN))) : price.gt(target.add(target.mul(REARM_MARGIN)));
}

export class AlertsService {
  private readonly db: Database;
  private readonly config: AlertsConfig;
  private readonly clock: Clock;
  private readonly notifications: NotificationsService;
  private readonly newId: () => string;

  constructor(options: { db: Database; config: AlertsConfig; clock: Clock; notifications: NotificationsService; idFactory?: () => string }) {
    this.db = options.db;
    this.config = options.config;
    this.clock = options.clock;
    this.notifications = options.notifications;
    this.newId = options.idFactory ?? (() => randomUUID());
  }

  list(userId: string): PriceAlertView[] {
    return this.db.all<Row>('SELECT * FROM price_alerts WHERE user_id = ? ORDER BY seq DESC', userId).map(toView);
  }

  create(userId: string, input: AlertInput): PriceAlertView {
    if (!input.targetPrice.isPositive()) throw new AppError(ErrorCodes.INVALID_REQUEST, 'targetPrice must be greater than 0', 400);
    const count = Number(this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM price_alerts WHERE user_id = ?', userId)?.n ?? 0);
    if (count >= this.config.maxPerUser) {
      throw new AppError(ErrorCodes.LIMIT_REACHED, `Можно создать не больше ${this.config.maxPerUser} оповещений`, 409, { max: this.config.maxPerUser });
    }
    const id = `alr_${this.newId()}`;
    const now = this.clock.now();
    this.db.run(
      `INSERT INTO price_alerts (id, user_id, coin_id, coin_symbol, coin_name, coin_image, condition, target_price, currency, enabled, status, created_at, updated_at, change_percent, base_price)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'waiting', ?, ?, ?, ?)`,
      id,
      userId,
      input.coinId,
      input.symbol,
      input.name,
      input.image,
      input.condition,
      input.targetPrice.toString(),
      input.currency,
      now,
      now,
      input.changePercent?.toString() ?? null,
      input.basePrice?.toString() ?? null,
    );
    return this.require(userId, id);
  }

  /** Changing the condition or the target re-arms the alert (status back to waiting). */
  update(userId: string, id: string, patch: { enabled?: boolean; condition?: AlertCondition; targetPrice?: Decimal }): PriceAlertView {
    const current = this.require(userId, id);
    if (patch.targetPrice !== undefined && !patch.targetPrice.isPositive()) throw new AppError(ErrorCodes.INVALID_REQUEST, 'targetPrice must be greater than 0', 400);
    const ruleChanged = patch.condition !== undefined || patch.targetPrice !== undefined;
    // A changed rule is no longer «N % from the price then»: the percent and its base are forgotten.
    // CASE keeps the statement constant; the flag is a bound value like the others.
    this.db.run(
      'UPDATE price_alerts SET enabled = ?, condition = ?, target_price = ?, status = ?, updated_at = ?, change_percent = CASE WHEN ? THEN NULL ELSE change_percent END, base_price = CASE WHEN ? THEN NULL ELSE base_price END WHERE id = ? AND user_id = ?',
      (patch.enabled ?? current.enabled) ? 1 : 0,
      patch.condition ?? current.condition,
      (patch.targetPrice ?? Decimal.parse(current.targetPrice)).toString(),
      ruleChanged ? 'waiting' : current.status,
      this.clock.now(),
      ruleChanged ? 1 : 0,
      ruleChanged ? 1 : 0,
      id,
      userId,
    );
    return this.require(userId, id);
  }

  remove(userId: string, id: string): void {
    if (this.db.run('DELETE FROM price_alerts WHERE id = ? AND user_id = ?', id, userId).changes === 0) {
      throw new AppError(ErrorCodes.NOT_FOUND, 'Alert not found', 404);
    }
  }

  /** One-time move of stage 11 on-device alerts to the account. Duplicates are skipped. */
  importAlerts(userId: string, items: readonly AlertInput[]): { imported: number; skipped: number } {
    let imported = 0;
    let skipped = 0;
    this.db.transaction(() => {
      const existing = new Set(this.list(userId).map((a) => `${a.coinId}|${a.currency}|${a.condition}|${a.targetPrice}`));
      for (const item of items) {
        const key = `${item.coinId}|${item.currency}|${item.condition}|${item.targetPrice.toString()}`;
        if (existing.has(key)) {
          skipped += 1;
          continue;
        }
        try {
          this.create(userId, item);
          existing.add(key);
          imported += 1;
        } catch (error) {
          if (error instanceof AppError && error.code === ErrorCodes.LIMIT_REACHED) {
            skipped += 1;
            continue;
          }
          throw error;
        }
      }
    });
    return { imported, skipped };
  }

  /** Distinct (currency -> coin ids) of enabled alerts, for the price check. */
  watchedCoins(): Map<string, string[]> {
    const rows = this.db.all<{ currency: string; coin_id: string }>('SELECT DISTINCT currency, coin_id FROM price_alerts WHERE enabled = 1');
    const groups = new Map<string, string[]>();
    for (const row of rows) groups.set(row.currency, [...(groups.get(row.currency) ?? []), row.coin_id]);
    return groups;
  }

  /**
   * Applies prices (key "coinId|currency") to every enabled alert in one transaction. Creates one
   * notification per newly triggered alert. Returns the ids that fired.
   */
  evaluate(prices: ReadonlyMap<string, Decimal>): string[] {
    const fired: string[] = [];
    const now = this.clock.now();
    this.db.transaction(() => {
      for (const row of this.db.all<Row>('SELECT * FROM price_alerts WHERE enabled = 1')) {
        const price = prices.get(`${row.coin_id}|${row.currency}`);
        if (price === undefined) continue;
        const target = Decimal.parse(row.target_price);
        const condition = row.condition as AlertCondition;
        let status = row.status;
        if (status !== 'triggered' && conditionMet(condition, target, price)) {
          fired.push(row.id);
          this.db.run(
            "UPDATE price_alerts SET status = 'triggered', triggered_at = ?, triggered_price = ?, last_price = ?, last_checked_at = ?, updated_at = ? WHERE id = ?",
            now,
            price.toString(),
            price.toString(),
            now,
            now,
            row.id,
          );
          const symbol = row.coin_symbol.toUpperCase();
          this.notifications.create(row.user_id, {
            kind: 'price_alert',
            title: `${symbol}: цена ${condition === 'above' ? 'выше' : 'ниже'} ${formatAmountRu(row.target_price, 8)} ${row.currency.toUpperCase()}`,
            body: `${row.coin_name}: сейчас ${formatAmountRu(price.toString(), 8)} ${row.currency.toUpperCase()} (данные CoinGecko).`,
            data: { alertId: row.id, coinId: row.coin_id },
          });
          continue;
        }
        if (status === 'triggered' && shouldRearm(condition, target, price)) status = 'waiting';
        this.db.run('UPDATE price_alerts SET status = ?, last_price = ?, last_checked_at = ? WHERE id = ?', status, price.toString(), now, row.id);
      }
    });
    return fired;
  }

  private require(userId: string, id: string): PriceAlertView {
    const row = this.db.get<Row>('SELECT * FROM price_alerts WHERE id = ? AND user_id = ?', id, userId);
    if (row === undefined) throw new AppError(ErrorCodes.NOT_FOUND, 'Alert not found', 404);
    return toView(row);
  }
}

/** Periodic price check. One run at a time; failures are logged and retried on the next tick. */
export class AlertMonitor {
  private readonly alerts: AlertsService;
  private readonly gateway: CoinGeckoGateway;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly intervalMs: number;
  private timer: unknown = null;
  private running: Promise<void> | null = null;
  lastRun: { at: number; ok: boolean; checked: number; fired: number } | null = null;

  constructor(options: { alerts: AlertsService; gateway: CoinGeckoGateway; clock: Clock; logger: Logger; intervalMs: number }) {
    this.alerts = options.alerts;
    this.gateway = options.gateway;
    this.clock = options.clock;
    this.logger = options.logger;
    this.intervalMs = options.intervalMs;
  }

  start(): void {
    if (this.timer !== null) return;
    this.timer = this.clock.setInterval(() => void this.runOnce(), this.intervalMs);
  }

  stop(): void {
    if (this.timer !== null) this.clock.clearInterval(this.timer);
    this.timer = null;
  }

  runOnce(): Promise<void> {
    if (this.running !== null) return this.running;
    this.running = this.check().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async check(): Promise<void> {
    const groups = this.alerts.watchedCoins();
    const prices = new Map<string, Decimal>();
    let ok = true;
    for (const [currency, ids] of groups) {
      for (let i = 0; i < ids.length; i += 100) {
        const chunk = ids.slice(i, i + 100);
        try {
          const { data } = await this.gateway.getJson('simple/price', new URLSearchParams({ ids: chunk.join(','), vs_currencies: currency, precision: 'full' }));
          const record = (typeof data === 'object' && data !== null ? data : {}) as Record<string, Record<string, unknown>>;
          for (const id of chunk) {
            const value = record[id]?.[currency];
            const text = typeof value === 'number' && value > 0 ? plainDecimalFromNumber(value) : null;
            const price = text === null ? null : Decimal.tryParse(text);
            if (price !== null && price.isPositive()) prices.set(`${id}|${currency}`, price);
          }
        } catch (error) {
          ok = false;
          this.logger.warn('Price alert check: prices unavailable', { currency, error: error instanceof Error ? error.message : String(error) });
        }
      }
    }
    const fired = prices.size > 0 ? this.alerts.evaluate(prices) : [];
    this.lastRun = { at: this.clock.now(), ok, checked: prices.size, fired: fired.length };
    if (fired.length > 0) this.logger.info('Price alerts fired', { count: fired.length });
  }
}
