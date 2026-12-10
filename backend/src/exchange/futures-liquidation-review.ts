import { Decimal } from '../common/decimal.ts';
import type { Database } from '../db/database.ts';
import { maintenanceMargin, pnlOf } from '../futures/futures-math.ts';
import { isFuturesWallet } from './futures-collateral.ts';
import { iterateOfflineOpenFuturesLots } from './futures-open-lots.ts';
import { readOfflineFuturesReferenceMark } from './futures-reference-mark.ts';

/** Assess isolated positions on one current, read-only view of the sandbox. */
export function reviewOfflineFuturesLiquidation(db: Database, wallet: string, now: number) {
  if (!isFuturesWallet(wallet)) throw new RangeError('Invalid offline futures wallet');
  return db.transaction(() => {
    const mark = readOfflineFuturesReferenceMark(db, now);
    if (mark.state === 'UNAVAILABLE') return mark;
    const record = db.get<{ scale: number }>("SELECT json_extract(rules, '$.quoteScale') AS scale FROM exchange_futures_rules WHERE id = 1");
    const scale = record?.scale;
    if (scale === undefined || !Number.isInteger(scale) || scale < 0 || scale > 12) {
      throw new Error('Invalid offline futures quote scale');
    }

    const price = Decimal.parse(mark.price);
    const positions = [];
    for (const lot of iterateOfflineOpenFuturesLots(db, wallet)) {
      const quantity = Decimal.parse(lot.quantity);
      const entry = Decimal.parse(lot.entryPrice);
      const margin = Decimal.parse(lot.lockedMargin);
      const side = lot.buyer === wallet ? 'LONG' : 'SHORT';
      const { equity, maintenance, belowMaintenance } =
        assessOfflineFuturesLot(side, entry, price, quantity, margin, scale);
      positions.push({
        fillId: lot.fillId, side, quantity: quantity.toString(),
        equity: equity.toString(), maintenanceMargin: maintenance.toString(),
        belowMaintenance,
        shortfall: equity.isNegative() ? equity.neg().toString() : '0',
      });
    }

    return { state: 'AVAILABLE' as const, mark, positions };
  }, 'deferred');
}

export function assessOfflineFuturesLot(side: 'LONG' | 'SHORT', entry: Decimal, mark: Decimal, quantity: Decimal,
  margin: Decimal, scale: number) {
  if (!entry.isPositive() || !quantity.isPositive() || !margin.isPositive()) throw new Error('Invalid isolated futures lot');
  const exactScale = Math.max(mark.scale, entry.scale) + quantity.scale;
  const equity = margin.add(pnlOf(side, entry, mark, quantity, exactScale));
  const maintenance = maintenanceMargin(entry.mul(quantity), scale);
  return { equity, maintenance, belowMaintenance: equity.lte(maintenance) };
}
