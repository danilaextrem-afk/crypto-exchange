import { compare, parseDecimal } from '../features/converter/utils/decimal.ts';
import type { spotPortfolioValuation } from './spotPortfolioValuation.ts';

type Valuation = NonNullable<ReturnType<typeof spotPortfolioValuation>>;
const BPS = 10_000n;
const byAsset = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

/**
 * Allocation of the priced subtotal only. Use integer largest-remainder apportionment so
 * the rendered shares sum to exactly 100%; stable asset ordering breaks equal remainders.
 * Never round the underlying value, include a missing mark, or assign a share to zero holdings.
 */
export function spotPortfolioAllocation(valuation: Valuation) {
  const assets = valuation.rows.map(row => row.asset).sort(byAsset);
  const priced = valuation.rows.flatMap(row => {
    if (row.value === null) return [];
    const amount = parseDecimal(row.value)!;
    return amount.units > 0n ? [{ asset: row.asset, value: row.value, amount }] : [];
  });
  if (priced.length === 0) return null;
  const subtotal = parseDecimal(valuation.subtotal)!;
  if (subtotal.units <= 0n) return null;
  const scale = Math.max(subtotal.scale, ...priced.map(row => row.amount.scale));
  const total = subtotal.units * 10n ** BigInt(scale - subtotal.scale);
  const amounts = priced.map(row => ({ ...row, units: row.amount.units * 10n ** BigInt(scale - row.amount.scale) }));
  if (amounts.reduce((sum, row) => sum + row.units, 0n) !== total) return null;

  const shares = amounts.map(row => {
    const scaled = row.units * BPS;
    const floor = Number(scaled / total);
    return { ...row, basisPoints: floor, remainder: scaled % total, belowOneBasisPoint: floor === 0 };
  });
  // Sum of the floors differs from 10,000 by fewer than the number of priced assets.
  let remaining = Number(BPS) - shares.reduce((sum, row) => sum + row.basisPoints, 0);
  const ranked = [...shares].sort((a, b) => a.remainder === b.remainder
    ? byAsset(a.asset, b.asset) : a.remainder > b.remainder ? -1 : 1);
  for (const row of ranked) {
    if (remaining === 0) break;
    row.basisPoints++;
    remaining--;
  }
  const segments = shares.sort((a, b) => compare(b.amount, a.amount) || byAsset(a.asset, b.asset))
    .map(row => ({
      asset: row.asset, value: row.value, basisPoints: row.basisPoints,
      belowOneBasisPoint: row.belowOneBasisPoint,
      // Color identity is independent of the changing value/rank (or disappearance of a mark).
      colorIndex: assets.indexOf(row.asset),
    }));
  return {
    quoteAsset: valuation.quoteAsset, subtotal: valuation.subtotal, complete: valuation.complete,
    unpricedAssets: valuation.rows.filter(row => row.value === null).map(row => row.asset).sort(byAsset),
    segments,
  };
}
