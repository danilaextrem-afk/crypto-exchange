import { Decimal } from '../common/decimal.ts';
import type { FundingEntry, PairPerformance, TradingPerformance, TradeEvent } from '../contracts/api-types.ts';
import { applyFillToPosition } from '../demo-trading/execution.ts';
import type { PositionState } from '../demo-trading/execution.ts';

/**
 * Phase 11: trading performance of a DEMO account, computed ONLY from the ledger the server wrote.
 *
 * Every fill wrote, in one transaction, a TRADE entry for the base asset, a TRADE entry for the quote
 * asset and (when positive) a FEE entry — all with the order id and the same time. Replaying those
 * events through the same average-cost rule the ledger uses (applyFillToPosition) gives the realized
 * result of every sale; their sum equals the realized P&L stored in demo_positions (tested).
 * A «closed trade» is a sale: a win when it realized more than 0, a loss when less.
 */
export interface LedgerRow {
  readonly seq: number;
  readonly kind: string;
  readonly asset: string;
  readonly amount: string;
  readonly order_id: string | null;
  readonly created_at: number;
}

const ZERO = Decimal.ZERO;
const HUNDRED = Decimal.fromInt(100);

/** Groups TRADE/TRADE/FEE rows of one fill into one event and computes the realized result of sales. */
export function tradeEvents(rows: readonly LedgerRow[], quoteAsset: string, precision: number): TradeEvent[] {
  const events: TradeEvent[] = [];
  const positions = new Map<string, PositionState>();
  type Draft = { orderId: string; at: number; asset: string | null; base: Decimal; quote: Decimal; fee: Decimal };
  let draft: Draft | null = null;
  const flush = () => {
    if (draft === null || draft.asset === null) {
      draft = null;
      return;
    }
    const side = draft.base.isPositive() ? 'BUY' : 'SELL';
    const quantity = draft.base.abs();
    const notional = draft.quote.abs();
    const before = positions.get(draft.asset) ?? { quantity: ZERO, costBasis: ZERO, realizedPnl: ZERO };
    const after = applyFillToPosition(before, { side, quantity, notional, fee: draft.fee }, precision);
    positions.set(draft.asset, after);
    events.push({
      orderId: draft.orderId,
      symbol: `${draft.asset}${quoteAsset}`,
      asset: draft.asset,
      side,
      quantity: quantity.toString(),
      price: quantity.isPositive() ? notional.div(quantity, precision, 'half-up').toString() : '0',
      notional: notional.toString(),
      fee: draft.fee.toString(),
      realizedPnl: side === 'SELL' ? after.realizedPnl.sub(before.realizedPnl).toString() : null,
      at: draft.at,
    });
    draft = null;
  };
  for (const row of rows) {
    if (row.kind === 'RESET') {
      flush();
      positions.clear();
      continue;
    }
    if (row.kind !== 'TRADE' && row.kind !== 'FEE') continue;
    const orderId = row.order_id ?? '';
    if (draft !== null && (draft.orderId !== orderId || draft.at !== Number(row.created_at) || (row.kind === 'TRADE' && row.asset !== quoteAsset && draft.asset !== null))) flush();
    draft ??= { orderId, at: Number(row.created_at), asset: null, base: ZERO, quote: ZERO, fee: ZERO };
    const amount = Decimal.parse(row.amount);
    if (row.kind === 'FEE') draft.fee = draft.fee.add(amount.abs());
    else if (row.asset === quoteAsset) draft.quote = draft.quote.add(amount);
    else {
      draft.asset = row.asset;
      draft.base = draft.base.add(amount);
    }
  }
  flush();
  return events;
}

interface Tally {
  orders: Set<string>;
  buys: number;
  sells: number;
  bought: Decimal;
  sold: Decimal;
  volume: Decimal;
  fees: Decimal;
  realized: Decimal;
  wins: number;
  losses: number;
  grossWin: Decimal;
  grossLoss: Decimal;
  best: Decimal | null;
  worst: Decimal | null;
}

function tally(): Tally {
  return { orders: new Set(), buys: 0, sells: 0, bought: ZERO, sold: ZERO, volume: ZERO, fees: ZERO, realized: ZERO, wins: 0, losses: 0, grossWin: ZERO, grossLoss: ZERO, best: null, worst: null };
}

function add(t: Tally, e: TradeEvent): void {
  t.orders.add(e.orderId);
  const qty = Decimal.parse(e.quantity);
  if (e.side === 'BUY') {
    t.buys += 1;
    t.bought = t.bought.add(qty);
  } else {
    t.sells += 1;
    t.sold = t.sold.add(qty);
  }
  t.volume = t.volume.add(Decimal.parse(e.notional));
  t.fees = t.fees.add(Decimal.parse(e.fee));
  if (e.realizedPnl !== null) {
    const r = Decimal.parse(e.realizedPnl);
    t.realized = t.realized.add(r);
    if (r.isPositive()) {
      t.wins += 1;
      t.grossWin = t.grossWin.add(r);
    } else if (r.isNegative()) {
      t.losses += 1;
      t.grossLoss = t.grossLoss.add(r.abs());
    }
    t.best = t.best === null || r.gt(t.best) ? r : t.best;
    t.worst = t.worst === null || r.lt(t.worst) ? r : t.worst;
  }
}

const pct = (part: number, whole: number): string | null => (whole === 0 ? null : Decimal.fromInt(part).mul(HUNDRED).div(Decimal.fromInt(whole), 2, 'half-up').toString());

export function summarize(t: Tally, precision: number) {
  const closed = t.wins + t.losses;
  return {
    orders: t.orders.size,
    buys: t.buys,
    sells: t.sells,
    volume: t.volume.toString(),
    fees: t.fees.toString(),
    realizedPnl: t.realized.toString(),
    wins: t.wins,
    losses: t.losses,
    winRatePercent: pct(t.wins, closed),
    averageWin: t.wins === 0 ? null : t.grossWin.div(Decimal.fromInt(t.wins), precision, 'half-up').toString(),
    averageLoss: t.losses === 0 ? null : t.grossLoss.div(Decimal.fromInt(t.losses), precision, 'half-up').neg().toString(),
    /** Gross wins ÷ gross losses; null without losses (it would be infinite). */
    profitFactor: t.grossLoss.isPositive() ? t.grossWin.div(t.grossLoss, 2, 'half-up').toString() : null,
    bestTrade: t.best?.toString() ?? null,
    worstTrade: t.worst?.toString() ?? null,
  };
}

/** UTC day «YYYY-MM-DD». */
export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function tradingPerformance(input: {
  rows: readonly LedgerRow[];
  quoteAsset: string;
  precision: number;
  unrealizedPnl: string | null;
  now: number;
  feeDays: number;
}): TradingPerformance {
  const events = tradeEvents(input.rows, input.quoteAsset, input.precision);
  const total = tally();
  const bySymbol = new Map<string, Tally>();
  const feesByDay = new Map<string, Decimal>();
  const since = input.now - input.feeDays * 86_400_000;
  for (const e of events) {
    add(total, e);
    const t = bySymbol.get(e.symbol) ?? tally();
    add(t, e);
    bySymbol.set(e.symbol, t);
    if (e.at >= since) feesByDay.set(utcDay(e.at), (feesByDay.get(utcDay(e.at)) ?? ZERO).add(Decimal.parse(e.fee)));
  }
  const funding: FundingEntry[] = input.rows
    .filter((r) => r.kind === 'INITIAL_DEPOSIT' || r.kind === 'RESET')
    .map((r) => ({ kind: r.kind as FundingEntry['kind'], asset: r.asset, amount: r.amount, at: Number(r.created_at) }));
  const pairs: PairPerformance[] = [...bySymbol.entries()]
    .map(([symbol, t]) => ({ symbol, bought: t.bought.toString(), sold: t.sold.toString(), ...summarize(t, input.precision) }))
    .sort((a, b) => Decimal.parse(b.volume).cmp(Decimal.parse(a.volume)));
  const realized = total.realized;
  const unrealized = input.unrealizedPnl === null ? null : Decimal.parse(input.unrealizedPnl);
  return {
    mode: 'DEMO',
    totals: { ...summarize(total, input.precision), unrealizedPnl: input.unrealizedPnl, totalPnl: unrealized === null ? null : realized.add(unrealized).toString() },
    pairs,
    feesByDay: [...feesByDay.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, amount]) => ({ day, amount: amount.toString() })),
    funding,
    payoutsSupported: false,
    recentTrades: events.slice(-50).reverse(),
    generatedAt: input.now,
  };
}
