import { Decimal } from '../common/decimal.ts';
import type { CaseService } from './cases.ts';
import type { ComplianceAction } from './gate.ts';
import type { ComplianceDeps } from './shared.ts';

/** What the live-trading code reports before it sends an order to a broker. */
export interface LiveOrderIntent {
  readonly userId: string;
  readonly action: Extract<ComplianceAction, 'live.trade_spot' | 'live.trade_derivatives'>;
  readonly symbol: string;
  /** Order value in the quote currency, a plain decimal string ("1250.5"). */
  readonly notionalQuote: string;
}

export type MonitorReason = 'MONITORING_NOT_CONFIGURED' | 'INVALID_INTENT' | 'ORDER_NOTIONAL_EXCEEDED' | 'DAILY_NOTIONAL_EXCEEDED' | 'VELOCITY_EXCEEDED' | 'COMPLIANCE_CASE_OPEN';

export type MonitorDecision = { readonly allowed: true } | { readonly allowed: false; readonly reasons: readonly MonitorReason[]; readonly caseOpened: boolean };

/**
 * Transaction-monitoring hook. Call `assessOrder` for every live order AFTER the gate allowed the
 * action. An allowed order is recorded (it counts toward the daily total and the hourly rate); a
 * refused one is not. Limits come from configuration; a limit of 0 means "not configured", and then
 * every order is refused. Exceeding the daily total or the hourly rate also opens a review case.
 */
export interface TransactionMonitor {
  assessOrder(intent: LiveOrderIntent): MonitorDecision;
}

const HOUR = 3_600_000;
const DAY = 86_400_000;

export class RuleBasedTransactionMonitor implements TransactionMonitor {
  private readonly deps: ComplianceDeps;
  private readonly cases: CaseService;

  constructor(deps: ComplianceDeps, cases: CaseService) {
    this.deps = deps;
    this.cases = cases;
  }

  get configured(): boolean {
    const m = this.deps.config.monitor;
    return m.maxOrderNotional.gt(Decimal.ZERO) && m.maxDailyNotional.gt(Decimal.ZERO) && m.maxOrdersPerHour > 0;
  }

  assessOrder(intent: LiveOrderIntent): MonitorDecision {
    const { db, clock, audit, config } = this.deps;
    const now = clock.now();
    const refuse = (reasons: MonitorReason[], openCase: boolean): MonitorDecision => {
      let caseOpened = false;
      if (openCase) caseOpened = this.cases.open(intent.userId, 'MONITORING_ALERT', reasons, 'system').created;
      audit('compliance.monitor_denied', { userId: intent.userId, details: { action: intent.action, reasons: reasons.join(' ').slice(0, 80), caseOpened } });
      return { allowed: false, reasons, caseOpened };
    };
    if (!this.configured) return refuse(['MONITORING_NOT_CONFIGURED'], false);
    const notional = Decimal.tryParse(intent.notionalQuote);
    if (notional === null || !notional.gt(Decimal.ZERO)) return refuse(['INVALID_INTENT'], false);
    if (this.cases.hasOpen(intent.userId)) return refuse(['COMPLIANCE_CASE_OPEN'], false);
    const reasons: MonitorReason[] = [];
    if (notional.gt(config.monitor.maxOrderNotional)) reasons.push('ORDER_NOTIONAL_EXCEEDED');
    let total = Decimal.ZERO;
    for (const row of db.all<{ notional: string }>('SELECT notional FROM compliance_monitor_events WHERE user_id = ? AND at > ?', intent.userId, now - DAY)) total = total.add(Decimal.parse(row.notional));
    const patterns = reasons.length;
    if (total.add(notional).gt(config.monitor.maxDailyNotional)) reasons.push('DAILY_NOTIONAL_EXCEEDED');
    const lastHour = Number(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM compliance_monitor_events WHERE user_id = ? AND at > ?', intent.userId, now - HOUR)?.n ?? 0);
    if (lastHour >= config.monitor.maxOrdersPerHour) reasons.push('VELOCITY_EXCEEDED');
    if (reasons.length > 0) return refuse(reasons, reasons.length > patterns);
    db.run('INSERT INTO compliance_monitor_events (user_id, at, action, notional) VALUES (?, ?, ?, ?)', intent.userId, now, intent.action, notional.toString());
    return { allowed: true };
  }
}

/** The default monitor: refuses every order. Used when compliance is not wired. */
export class DenyAllMonitor implements TransactionMonitor {
  assessOrder(): MonitorDecision {
    return { allowed: false, reasons: ['MONITORING_NOT_CONFIGURED'], caseOpened: false };
  }
}
