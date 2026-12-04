import { DECIMAL_ZERO, mul, parseDecimal, toPlainString } from '../features/converter/utils/decimal.ts';
import type { Decimal } from '../features/converter/utils/decimal.ts';
import type { IndependentSpotAccountView } from './independentSpotAccount.ts';

export const SPOT_MARK_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export type SpotValuationSnapshot = Pick<IndependentSpotAccountView, 'balances' | 'serverTime' | 'valuation'>;
type MarkStatus = 'quote' | 'fresh' | 'missing' | 'stale' | 'future' | 'zero';

function add(a: Decimal, b: Decimal): Decimal {
  const scale = Math.max(a.scale, b.scale);
  return { units: a.units * 10n ** BigInt(scale - a.scale) + b.units * 10n ** BigInt(scale - b.scale), scale };
}
function plain(value: Decimal): string { return toPlainString(parseDecimal(toPlainString(value))!); }

/** Indicative sandbox value, not executable proceeds, fiat worth, or P&L.
 * The reference clock is the atomic account snapshot, never device time.
 */
export function spotPortfolioValuation(snapshot: SpotValuationSnapshot) {
  if (snapshot.valuation === null) return null;
  const { quoteAsset, marks } = snapshot.valuation;
  const byBase = new Map(marks.map(mark => [mark.base, mark]));
  let subtotal = DECIMAL_ZERO;
  let unpriced = 0;
  const rows = snapshot.balances.map(balance => {
    const quantity = add(parseDecimal(balance.available)!, parseDecimal(balance.locked)!);
    const mark = byBase.get(balance.asset);
    let status: MarkStatus;
    let value: Decimal | null = null;
    if (balance.asset === quoteAsset) {
      status = 'quote';
      value = quantity;
    } else if (quantity.units === 0n) {
      status = 'zero';
      value = DECIMAL_ZERO;
    } else if (!mark || mark.price === null || mark.executedAt === null) {
      status = 'missing';
    } else if (mark.executedAt > snapshot.serverTime) {
      status = 'future';
    } else if (snapshot.serverTime - mark.executedAt > SPOT_MARK_MAX_AGE_MS) {
      status = 'stale';
    } else {
      status = 'fresh';
      value = mul(quantity, parseDecimal(mark.price)!);
    }
    if (value === null) unpriced++;
    else subtotal = add(subtotal, value);
    return {
      asset: balance.asset, quantity: plain(quantity), status, price: mark?.price ?? null,
      executedAt: mark?.executedAt ?? null, value: value === null ? null : plain(value),
    };
  });
  return { quoteAsset, serverTime: snapshot.serverTime, subtotal: plain(subtotal), unpriced, complete: unpriced === 0, rows };
}
