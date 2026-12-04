import { parseDecimal, toPlainString, mul, DECIMAL_ZERO } from '../features/converter/utils/decimal.ts';
import type { Decimal } from '../features/converter/utils/decimal.ts';
import type { IndependentSpotBalance, IndependentSpotExecution } from './independentSpotAccount.ts';

function add(a: Decimal, b: Decimal): Decimal {
  const scale = Math.max(a.scale, b.scale);
  return { units: a.units * 10n ** BigInt(scale - a.scale) + b.units * 10n ** BigInt(scale - b.scale), scale };
}

function plain(value: Decimal): string {
  return toPlainString(parseDecimal(toPlainString(value))!);
}

/** Quantities are never summed across different assets. No assumed market valuation. */
export function spotAssetAllocation(balance: IndependentSpotBalance) {
  const available = parseDecimal(balance.available)!;
  const locked = parseDecimal(balance.locked)!;
  const total = add(available, locked);
  const lockedUnits = locked.units * 10n ** BigInt(total.scale - locked.scale);
  return { total: plain(total), lockedPercent: total.units === 0n ? 0 : Number(lockedUnits * 10_000n / total.units) / 100 };
}

export function spotExecutionNotional(row: IndependentSpotExecution): string {
  return toPlainString(mul(parseDecimal(row.price)!, parseDecimal(row.quantity)!));
}

/** Fee sums are grouped by actual fee currency, restricted to the displayed page. */
export function spotExecutionFees(rows: readonly IndependentSpotExecution[]) {
  const fees = new Map<string, Decimal>();
  for (const row of rows) fees.set(row.feeAsset, add(fees.get(row.feeAsset) ?? DECIMAL_ZERO, parseDecimal(row.fee)!));
  return [...fees.entries()].map(([asset, value]) => ({ asset, amount: plain(value) }));
}
