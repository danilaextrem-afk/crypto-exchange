import { Decimal } from '../common/decimal.ts';
import type { Database } from '../db/database.ts';
import { maintenanceMargin, pnlOf } from '../futures/futures-math.ts';
import { isFuturesWallet } from './futures-collateral.ts';
import { isSpotSequence } from './spot-command-queue.ts';

type GrossPosition = { positionLots: number; quantity: string };
type RiskRow = {
  symbol: string;
  quoteScale: number;
  markPrice: string;
  quantity: string | null;
  entryPrice: string | null;
  initialMargin: string | null;
  side: 'LONG' | 'SHORT' | null;
};

export type OfflineFuturesRisk =
  | { state: 'UNAVAILABLE'; reason: 'MARK_NOT_FOUND' }
  | {
    state: 'AVAILABLE';
    symbol: string;
    observedMark: { fillId: string; price: string };
    grossLong: GrossPosition;
    grossShort: GrossPosition;
    lockedInitialMargin: string;
    unrealizedPnl: string;
    maintenanceRequirement: string;
  };

/**
 * Observe the wallet immediately after a specified committed fill. The selected fill's
 * price is an observation only. The projection uses the entry-notional maintenance
 * formula per isolated lot and reports exact signed PnL without settlement rounding.
 */
export function projectOfflineFuturesRisk(
  db: Pick<Database, 'iterate'>,
  accountId: string,
  markFillId: string,
): OfflineFuturesRisk {
  if (!isFuturesWallet(accountId)) throw new RangeError('Invalid offline futures wallet');
  if (!isSpotSequence(markFillId)) return { state: 'UNAVAILABLE', reason: 'MARK_NOT_FOUND' };

  // One SELECT keeps the observed mark, rules and positions on one SQLite snapshot.
  const rows = db.iterate<RiskRow>(
    `SELECT json_extract(rules.rules, '$.symbol') AS symbol, json_extract(rules.rules, '$.quoteScale') AS quoteScale,
       mark.price AS markPrice, COALESCE(reduction.remaining_quantity, position.quantity) AS quantity,
       position.price AS entryPrice, COALESCE(reduction.remaining_margin, position.margin_per_side) AS initialMargin,
       CASE WHEN position.buyer = ? THEN 'LONG' WHEN position.seller = ? THEN 'SHORT' END AS side
     FROM exchange_futures_fills mark
     JOIN exchange_futures_rules rules ON rules.id = 1
     LEFT JOIN exchange_futures_fills position
       ON position.id <= mark.id AND (position.buyer = ? OR position.seller = ?)
     LEFT JOIN exchange_futures_reductions reduction ON reduction.id = (
       SELECT id FROM exchange_futures_reductions WHERE fill_id = position.id AND after_fill_id < mark.id
       ORDER BY id DESC LIMIT 1
     )
     WHERE mark.id = ?`,
    accountId, accountId, accountId, accountId, markFillId,
  );
  let observed: { symbol: string; price: Decimal } | undefined;
  const long = { positionLots: 0, quantity: Decimal.ZERO };
  const short = { positionLots: 0, quantity: Decimal.ZERO };
  let margin = Decimal.ZERO;
  let pnl = Decimal.ZERO;
  let maintenance = Decimal.ZERO;
  for (const row of rows) {
    observed ??= { symbol: row.symbol, price: Decimal.parse(row.markPrice) };
    if (!observed.price.isPositive() || !Number.isInteger(row.quoteScale) || row.quoteScale < 0 || row.quoteScale > 12) {
      throw new Error('Invalid offline futures mark evidence');
    }
    if (row.side === null) continue;
    const size = Decimal.parse(row.quantity!);
    const entry = Decimal.parse(row.entryPrice!);
    const initial = Decimal.parse(row.initialMargin!);
    if (size.isZero() && initial.isZero()) continue;
    if (!size.isPositive() || !entry.isPositive() || !initial.isPositive() || initial.scale > row.quoteScale) {
      throw new Error('Invalid offline futures position evidence');
    }
    const gross = row.side === 'LONG' ? long : short;
    gross.positionLots += 1;
    gross.quantity = gross.quantity.add(size);
    margin = margin.add(initial);
    const exactPnlScale = Math.max(entry.scale, observed.price.scale) + size.scale;
    pnl = pnl.add(pnlOf(row.side, entry, observed.price, size, exactPnlScale));
    maintenance = maintenance.add(maintenanceMargin(entry.mul(size), row.quoteScale));
  }
  if (observed === undefined) return { state: 'UNAVAILABLE', reason: 'MARK_NOT_FOUND' };
  return {
    state: 'AVAILABLE',
    symbol: observed.symbol,
    observedMark: { fillId: markFillId, price: observed.price.toString() },
    grossLong: { positionLots: long.positionLots, quantity: long.quantity.toString() },
    grossShort: { positionLots: short.positionLots, quantity: short.quantity.toString() },
    lockedInitialMargin: margin.toString(),
    unrealizedPnl: pnl.toString(),
    maintenanceRequirement: maintenance.toString(),
  };
}
