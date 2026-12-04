import { compare, DECIMAL_ZERO, mul, parseDecimal, toPlainString } from '../features/converter/utils/decimal.ts';
import type { Decimal } from '../features/converter/utils/decimal.ts';
import type { IndependentSpotExecutionPage } from './independentSpotAccount.ts';

const DAY_MS = 86_400_000;
export const SPOT_TURNOVER_WINDOWS = [7, 30] as const;
export type SpotTurnoverWindow = typeof SPOT_TURNOVER_WINDOWS[number];

type DaySum = { buy: Decimal; sell: Decimal; count: number };
type Day = { day: number; buy: string; sell: string; count: number };
type Market = { symbol: string; days: Day[] };

export type SpotExecutionActivity = {
  latestDay: number | null;
  hasEarlier: boolean;
  markets: Market[];
};

function add(a: Decimal, b: Decimal): Decimal {
  const scale = Math.max(a.scale, b.scale);
  return { units: a.units * 10n ** BigInt(scale - a.scale) + b.units * 10n ** BigInt(scale - b.scale), scale };
}
function plain(value: Decimal): string { return toPlainString(parseDecimal(toPlainString(value))!); }
function utcDate(day: number): string { return new Date(day * DAY_MS).toISOString().split('T')[0]!; }

/** A bounded daily view of exactly the validated private snapshot; never mix markets. */
export function spotExecutionActivity(page: IndependentSpotExecutionPage): SpotExecutionActivity {
  const groups = new Map<string, Map<number, DaySum>>();
  let latestDay: number | null = null;
  for (const row of page.items) {
    const day = Math.floor(row.executedAt / DAY_MS);
    latestDay = latestDay === null ? day : Math.max(latestDay, day);
    let market = groups.get(row.symbol);
    if (!market) { market = new Map(); groups.set(row.symbol, market); }
    let sum = market.get(day);
    if (!sum) { sum = { buy: DECIMAL_ZERO, sell: DECIMAL_ZERO, count: 0 }; market.set(day, sum); }
    const side = row.side === 'BUY' ? 'buy' : 'sell';
    sum[side] = add(sum[side], mul(parseDecimal(row.price)!, parseDecimal(row.quantity)!));
    sum.count++;
  }
  return {
    latestDay, hasEarlier: page.nextCursor !== null,
    markets: [...groups.entries()].map(([symbol, days]) => ({
      symbol, days: [...days.entries()].map(([day, sum]) => ({
        day, buy: plain(sum.buy), sell: plain(sum.sell), count: sum.count,
      })).sort((a, b) => a.day - b.day),
    })).sort((a, b) => a.symbol.localeCompare(b.symbol)),
  };
}

/** Only graph geometry is rounded to basis points. All displayed money amounts stay exact. */
function basisPoints(value: Decimal, max: Decimal): number {
  if (max.units === 0n) return 0;
  const scale = Math.max(value.scale, max.scale);
  return Number(value.units * 10n ** BigInt(scale - value.scale) * 10_000n /
    (max.units * 10n ** BigInt(scale - max.scale)));
}

/** Windows share the UTC anchor of the newest observed execution (not the local clock).
 * Missing rows mean no observed execution in the snapshot, not a verified zero if truncated.
 */
export function spotTurnoverChart(activity: SpotExecutionActivity, symbol: string, window: SpotTurnoverWindow) {
  const market = activity.markets.find(row => row.symbol === symbol);
  if (!market || activity.latestDay === null || !SPOT_TURNOVER_WINDOWS.includes(window)) return null;
  const end = activity.latestDay;
  const start = Math.max(0, end - window + 1);
  const lookup = new Map(market.days.map(row => [row.day, row]));
  const days = Array.from({ length: end - start + 1 }, (_, i) => {
    const day = start + i;
    const observed = lookup.get(day);
    const buy = parseDecimal(observed?.buy ?? '0')!;
    const sell = parseDecimal(observed?.sell ?? '0')!;
    return { date: utcDate(day), count: observed?.count ?? 0, buy, sell, total: add(buy, sell) };
  });
  let peak = DECIMAL_ZERO;
  let totalBuy = DECIMAL_ZERO;
  let totalSell = DECIMAL_ZERO;
  let count = 0;
  for (const day of days) {
    if (compare(day.total, peak) > 0) peak = day.total;
    totalBuy = add(totalBuy, day.buy);
    totalSell = add(totalSell, day.sell);
    count += day.count;
  }
  return {
    symbol, start: utcDate(start), end: utcDate(end), hasEarlier: activity.hasEarlier, count,
    buy: plain(totalBuy), sell: plain(totalSell), total: plain(add(totalBuy, totalSell)), peak: plain(peak),
    days: days.map(day => ({
      date: day.date, count: day.count, buy: plain(day.buy), sell: plain(day.sell), total: plain(day.total),
      buyBasisPoints: basisPoints(day.buy, peak), sellBasisPoints: basisPoints(day.sell, peak),
    })),
  };
}
