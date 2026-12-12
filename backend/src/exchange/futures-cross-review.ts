import { Decimal } from '../common/decimal.ts';
import type { Database } from '../db/database.ts';
import { FuturesCollateral } from './futures-collateral.ts';
import { reviewOfflineFuturesLiquidation } from './futures-liquidation-review.ts';

/** Read-only pooled collateral stress test. Never changes the isolated settlement mode. */
export function reviewOfflineCrossMargin(db: Database, wallet: string, now: number) {
  return db.transaction(() => {
    const review = reviewOfflineFuturesLiquidation(db, wallet, now);
    if (review.state === 'UNAVAILABLE') return review;
    const { scale } = db.get<{ scale: number }>(
      "SELECT json_extract(rules, '$.quoteScale') AS scale FROM exchange_futures_rules WHERE id = 1")!;
    const collateral = new FuturesCollateral(db, scale);
    if (collateral.reconcile().length) throw new Error('Unreconciled futures collateral');
    const available = collateral.balance(wallet, 'AVAILABLE');
    const locked = collateral.balance(wallet, 'POSITION_LOCK');
    let equity = available, maintenance = Decimal.ZERO, netQuantity = Decimal.ZERO;
    for (const lot of review.positions) {
      equity = equity.add(Decimal.parse(lot.equity));
      maintenance = maintenance.add(Decimal.parse(lot.maintenanceMargin));
      const size = Decimal.parse(lot.quantity);
      netQuantity = netQuantity.add(lot.side === 'LONG' ? size : size.neg());
    }
    let grossRealized = Decimal.ZERO;
    for (const row of db.iterate<{ buyer: string; long_pnl: string }>(
      `SELECT f.buyer, r.long_pnl FROM exchange_futures_reductions r
        JOIN exchange_futures_fills f ON f.id = r.fill_id WHERE f.buyer = ? OR f.seller = ?`, wallet, wallet)) {
      const pnl = Decimal.parse(row.long_pnl);
      grossRealized = grossRealized.add(row.buyer === wallet ? pnl : pnl.neg());
    }
    // Realized cash flows already affect balances. Pending order reserves stay unavailable.
    return {
      state: 'AVAILABLE' as const, mark: review.mark, netQuantity: netQuantity.toString(),
      grossRealizedPnl: grossRealized.toString(), unrealizedPnl: equity.sub(available).sub(locked).toString(),
      equity: equity.toString(), maintenance: maintenance.toString(),
      belowMaintenance: review.positions.length > 0 && equity.lte(maintenance),
      isolatedBreaches: review.positions.filter(lot => lot.belowMaintenance).map(lot => lot.fillId),
    };
  }, 'deferred');
}
