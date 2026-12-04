import { parseDecimal, toPlainString, mul, div, DECIMAL_ZERO } from '../features/converter/utils/decimal.ts';
import type { Decimal } from '../features/converter/utils/decimal.ts';
import type { IndependentSpotExecutionPage } from './independentSpotAccount.ts';
import { spotExecutionFees } from './spotPortfolio.ts';

export const SPOT_ANALYTICS_LIMIT = 200;

type Accumulator = { count: number; quantity: Decimal; notional: Decimal };
type Group = { symbol: string; buy: Accumulator; sell: Accumulator; maker: number; taker: number };

function empty(): Accumulator { return { count: 0, quantity: DECIMAL_ZERO, notional: DECIMAL_ZERO }; }
function add(a: Decimal, b: Decimal): Decimal {
  const scale = Math.max(a.scale, b.scale);
  return { units: a.units * 10n ** BigInt(scale - a.scale) + b.units * 10n ** BigInt(scale - b.scale), scale };
}
function plain(value: Decimal): string {
  return toPlainString(parseDecimal(toPlainString(value))!);
}
function summary(value: Accumulator) {
  // VWAP is a ratio (may be repeating), unlike the exact gross sums.
  const average = div(value.notional, value.quantity, 12);
  return {
    count: value.count, quantity: plain(value.quantity), notional: plain(value.notional),
    averagePrice: average === null ? null : toPlainString(average),
  };
}

/** Descriptive metrics for a single validated execution page. Never infer cost basis or P&L. */
export function spotExecutionAnalytics(page: IndependentSpotExecutionPage) {
  const groups = new Map<string, Group>();
  for (const row of page.items) {
    let group = groups.get(row.symbol);
    if (!group) {
      group = { symbol: row.symbol, buy: empty(), sell: empty(), maker: 0, taker: 0 };
      groups.set(row.symbol, group);
    }
    const side = row.side === 'BUY' ? group.buy : group.sell;
    const quantity = parseDecimal(row.quantity)!;
    side.count++;
    side.quantity = add(side.quantity, quantity);
    side.notional = add(side.notional, mul(parseDecimal(row.price)!, quantity));
    group[row.role]++;
  }
  return {
    count: page.items.length,
    hasEarlier: page.nextCursor !== null,
    markets: [...groups.values()].map(group => ({
      symbol: group.symbol, buy: summary(group.buy), sell: summary(group.sell),
      maker: group.maker, taker: group.taker,
    })).sort((a, b) => a.symbol.localeCompare(b.symbol)),
    fees: spotExecutionFees(page.items).sort((a, b) => a.asset.localeCompare(b.asset)),
  };
}
