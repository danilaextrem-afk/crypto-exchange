import type { Clock } from '../common/clock.ts';
import { Decimal } from '../common/decimal.ts';
import type { DemoConfig } from '../config/config.ts';
import type { DemoPortfolio, PortfolioHistory, PortfolioPosition, TradingPerformance, TradeEvent } from '../contracts/api-types.ts';
import type { Database } from '../db/database.ts';
import type { FuturesService } from '../futures/futures-service.ts';
import type { DemoLedger } from '../demo-trading/demo-ledger.ts';
import type { QuoteService } from '../spread-engine/quote-service.ts';
import { portfolioAnalytics } from './analytics.ts';
import { tradeEvents, tradingPerformance } from './performance.ts';
import type { LedgerRow } from './performance.ts';

/** Finds the live quote of a base asset (e.g. BTC -> BTCUSDT). Implemented with the MarketHub. */
export interface MarkSource {
  quoteFor(asset: string): { symbol: string; quotes: QuoteService } | undefined;
  /** CoinGecko id of a base asset (the shared asset identifier), null when unknown. */
  coinIdFor?(asset: string): string | null;
}

/**
 * Valuation of the DEMO account.
 *  - positions use average cost (buy fees included in the cost, sell fees deducted from proceeds);
 *  - the mark price is the VeltriX BID: what the user would receive selling now (before the fee
 *    and before depth effects);
 *  - when a pair has no live quote its value is unknown (null), never estimated, and
 *    `pricesComplete` is false so the app can say so.
 */
export class PortfolioService {
  private readonly ledger: DemoLedger;
  private readonly marks: MarkSource;
  private readonly config: DemoConfig;
  private readonly quoteAsset: string;
  private readonly db: Database;
  private readonly clock: Clock;
  private readonly futures: FuturesService | undefined;

  constructor(options: { ledger: DemoLedger; marks: MarkSource; config: DemoConfig; quoteAsset: string; db: Database; clock: Clock; futures?: FuturesService }) {
    this.futures = options.futures;
    this.ledger = options.ledger;
    this.marks = options.marks;
    this.config = options.config;
    this.quoteAsset = options.quoteAsset;
    this.db = options.db;
    this.clock = options.clock;
  }

  get(userId: string): DemoPortfolio {
    const precision = this.config.quotePrecision;
    const account = this.ledger.getAccount(userId);
    const balances = this.ledger.balances(userId);
    // Funds reserved by open BUY limit orders still belong to the account: cash = free + locked.
    const cashLocked = this.ledger.lockedBalances(userId).get(this.quoteAsset) ?? Decimal.ZERO;
    const cash = (balances.get(this.quoteAsset) ?? Decimal.ZERO).add(cashLocked);
    const positions: PortfolioPosition[] = [];
    let positionsValue: Decimal | null = Decimal.ZERO;
    let unrealized: Decimal | null = Decimal.ZERO;
    let realized = Decimal.ZERO;
    let costBasisTotal = Decimal.ZERO;

    for (const row of this.ledger.positions(userId)) {
      realized = realized.add(row.realizedPnl);
      if (row.quantity.isZero() && row.realizedPnl.isZero()) continue;
      costBasisTotal = costBasisTotal.add(row.costBasis);
      const source = this.marks.quoteFor(row.asset);
      const quote = source?.quotes.getQuote();
      const mark = quote !== undefined && quote.ok ? quote.quote.bid : null;
      const value = mark === null ? null : row.quantity.mul(mark).roundToScale(precision, 'half-up');
      const pnl = value === null ? null : value.sub(row.costBasis);
      if (row.quantity.isPositive()) {
        positionsValue = positionsValue === null || value === null ? null : positionsValue.add(value);
        unrealized = unrealized === null || pnl === null ? null : unrealized.add(pnl);
      }
      positions.push({
        asset: row.asset,
        symbol: source?.symbol ?? null,
        quantity: row.quantity.toString(),
        costBasis: row.costBasis.toString(),
        averageCost: row.quantity.isPositive() ? row.costBasis.div(row.quantity, precision, 'half-up').toString() : null,
        markPrice: mark?.toString() ?? null,
        marketValue: row.quantity.isPositive() ? (value?.toString() ?? null) : '0',
        unrealizedPnl: row.quantity.isPositive() ? (pnl?.toString() ?? null) : '0',
        unrealizedPnlPercent:
          row.quantity.isPositive() && pnl !== null && row.costBasis.isPositive() ? pnl.mul(Decimal.fromInt(100)).div(row.costBasis, 2, 'half-up').toString() : null,
        realizedPnl: row.realizedPnl.toString(),
        priceStatus: mark === null ? 'unavailable' : 'live',
      });
    }

    const initial = Decimal.parse(account.initialBalance);
    // Futures simulator: the isolated margin of open positions still belongs to the account; their PnL joins only on live prices.
    const fut = this.futures?.valuation(userId) ?? null;
    const futuresValue = fut === null ? Decimal.ZERO : fut.margin.add(fut.unrealizedPnl ?? Decimal.ZERO);
    const equity = positionsValue === null ? null : cash.add(positionsValue).add(futuresValue);
    const totalPnl = equity === null ? null : equity.sub(initial);
    const snapshot = {
      mode: 'DEMO' as const,
      quoteAsset: this.quoteAsset,
      cash: cash.toString(),
      cashLocked: cashLocked.toString(),
      initialBalance: initial.toString(),
      positions,
      totals: {
        positionsValue: positionsValue?.toString() ?? null,
        equity: equity?.toString() ?? null,
        costBasis: costBasisTotal.toString(),
        unrealizedPnl: unrealized?.toString() ?? null,
        realizedPnl: realized.toString(),
        totalPnl: totalPnl?.toString() ?? null,
        totalPnlPercent: totalPnl === null || !initial.isPositive() ? null : totalPnl.mul(Decimal.fromInt(100)).div(initial, 2, 'half-up').toString(),
        feesPaid: this.feesPaid(userId).toString(),
      },
      pricesComplete: positionsValue !== null,
      futures: { margin: (fut?.margin ?? Decimal.ZERO).toString(), unrealizedPnl: fut === null ? '0' : (fut.unrealizedPnl?.toString() ?? null), pricesLive: fut === null || fut.pricesLive },
      valuation: 'VELTRIX_BID' as const,
      asOf: this.clock.now(),
    };
    return { ...snapshot, analytics: portfolioAnalytics(snapshot, (asset) => this.marks.coinIdFor?.(asset) ?? null) };
  }

  // ---------------------------------------------------------------- value history (Phase 4)

  /**
   * Records today's value of the account (UTC day) if every position has a live price. Repeated
   * calls during the day overwrite it, so a day keeps its last complete value. Returns false when
   * prices were incomplete: then nothing is written and the day keeps its previous value or a gap.
   */
  snapshot(userId: string): boolean {
    const view = this.get(userId);
    if (!view.pricesComplete || view.totals.equity === null || view.totals.positionsValue === null) return false;
    // An account whose futures positions have no live price is not written down from a margin-only figure.
    if (view.futures?.pricesLive === false) return false;
    const now = this.clock.now();
    this.db.run(
      'INSERT INTO demo_equity_snapshots (user_id, day, equity, cash, positions_value, taken_at) VALUES (?, ?, ?, ?, ?, ?) ' +
        'ON CONFLICT(user_id, day) DO UPDATE SET equity = excluded.equity, cash = excluded.cash, positions_value = excluded.positions_value, taken_at = excluded.taken_at',
      userId,
      new Date(now).toISOString().slice(0, 10),
      view.totals.equity,
      view.cash,
      view.totals.positionsValue,
      now,
    );
    return true;
  }

  /** Snapshot of every DEMO account (background job). Returns how many were written. */
  snapshotAll(): number {
    let written = 0;
    for (const row of this.db.all<{ user_id: string }>('SELECT user_id FROM demo_accounts')) {
      if (this.snapshot(row.user_id)) written += 1;
    }
    return written;
  }

  private ledgerRows(userId: string): LedgerRow[] {
    return this.db.all<LedgerRow>('SELECT seq, kind, asset, amount, order_id, created_at FROM demo_ledger WHERE user_id = ? ORDER BY seq ASC', userId);
  }

  /** Phase 11: realized result per sale, win rate, fees, funding and per-pair figures — from the ledger only. */
  performance(userId: string, feeDays: number): TradingPerformance {
    const portfolio = this.get(userId);
    return tradingPerformance({ rows: this.ledgerRows(userId), quoteAsset: this.quoteAsset, precision: this.config.quotePrecision, unrealizedPnl: portfolio.totals.unrealizedPnl, now: this.clock.now(), feeDays });
  }

  /** Every fill of the account, oldest first (for the journal). */
  events(userId: string): TradeEvent[] {
    this.ledger.ensureAccount(userId);
    return tradeEvents(this.ledgerRows(userId), this.quoteAsset, this.config.quotePrecision);
  }

  history(userId: string, days: number): PortfolioHistory {
    const account = this.ledger.getAccount(userId);
    const from = new Date(this.clock.now() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
    const rows = this.db.all<{ day: string; equity: string; taken_at: number }>(
      'SELECT day, equity, taken_at FROM demo_equity_snapshots WHERE user_id = ? AND day >= ? ORDER BY day ASC',
      userId,
      from,
    );
    const points = rows.map((r) => ({ day: r.day, equity: r.equity, takenAt: Number(r.taken_at) }));
    const first = points[0];
    const last = points.at(-1);
    let changePercent: string | null = null;
    if (first !== undefined && last !== undefined && points.length >= 2) {
      const start = Decimal.parse(first.equity);
      if (start.isPositive()) changePercent = Decimal.parse(last.equity).sub(start).mul(Decimal.fromInt(100)).div(start, 2, 'half-up').toString();
    }
    return { mode: 'DEMO', quoteAsset: this.quoteAsset, days, initialBalance: Decimal.parse(account.initialBalance).toString(), points, changePercent };
  }

  private feesPaid(userId: string): Decimal {
    let total = Decimal.ZERO;
    for (const row of this.db.all<{ amount: string }>("SELECT amount FROM demo_ledger WHERE user_id = ? AND kind = 'FEE'", userId)) {
      total = total.add(Decimal.parse(row.amount).abs());
    }
    return total;
  }
}
