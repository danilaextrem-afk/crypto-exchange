import { compare, parseDecimal, toPlainString, DECIMAL_ZERO } from '../features/converter/utils/decimal.ts';
import type { Decimal } from '../features/converter/utils/decimal.ts';
import type { IndependentSpotBook, IndependentSpotLevel } from './independentSpot.ts';

export const SPOT_DEPTH_OPTIONS = [5, 10, 20, 50] as const;
export type SpotDepth = typeof SPOT_DEPTH_OPTIONS[number];

function aligned(a: Decimal, b: Decimal) {
  const scale = Math.max(a.scale, b.scale);
  return { a: a.units * 10n ** BigInt(scale - a.scale), b: b.units * 10n ** BigInt(scale - b.scale), scale };
}

function add(a: Decimal, b: Decimal): Decimal {
  const v = aligned(a, b);
  return { units: v.a + v.b, scale: v.scale };
}

function plain(value: Decimal): string {
  return toPlainString(parseDecimal(toPlainString(value))!);
}

/** Visual percentages are bounded integers; no price or amount is converted to floating point. */
function ratioBasisPoints(value: Decimal, total: Decimal): number {
  const v = aligned(value, total);
  return v.b === 0n ? 0 : Number(v.a * 10_000n / v.b);
}

function cumulative(levels: readonly IndependentSpotLevel[], depth: SpotDepth) {
  let total = DECIMAL_ZERO;
  const rows = levels.slice(0, depth).map(level => {
    total = add(total, parseDecimal(level.quantity)!);
    return { ...level, total };
  });
  return { rows, total };
}

/** Both sides use the same scale, based on the larger visible cumulative quantity.
 * The spread is absolute quote difference and relative to the exact midpoint.
 * Missing sides mean no spread, not a zero spread or an implied last price. */
export function spotDepthView(book: IndependentSpotBook, depth: SpotDepth) {
  const bids = cumulative(book.bids, depth);
  const asks = cumulative(book.asks, depth);
  const max = compare(bids.total, asks.total) >= 0 ? bids.total : asks.total;
  const rows = (side: typeof bids) => side.rows.map(({ total, ...level }) => ({
    ...level, cumulative: plain(total), widthPercent: ratioBasisPoints(total, max) / 100,
  }));
  let spread: { absolute: string; percent: string } | null = null;
  if (book.bids[0] && book.asks[0]) {
    const prices = aligned(parseDecimal(book.asks[0].price)!, parseDecimal(book.bids[0].price)!);
    const difference = { units: prices.a - prices.b, scale: prices.scale };
    const sum = prices.a + prices.b;
    // Relative to midpoint: difference * 2 / sum * 100, displayed to four decimal places.
    const numerator = difference.units * 2_000_000n;
    const rounded = (numerator + sum / 2n) / sum;
    spread = { absolute: plain(difference), percent: toPlainString({ units: rounded, scale: 4 }) };
  }
  return {
    bids: rows(bids), asks: rows(asks),
    bidTotal: plain(bids.total), askTotal: plain(asks.total),
    spread, bidLevels: book.bids.length, askLevels: book.asks.length,
  };
}
export type SpotDepthRow = ReturnType<typeof spotDepthView>['bids'][number];
