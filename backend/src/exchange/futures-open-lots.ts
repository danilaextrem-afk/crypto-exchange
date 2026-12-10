import type { Database } from '../db/database.ts';

type OpenFuturesLot = {
  fillId: string;
  buyer: string;
  seller: string;
  entryPrice: string;
  quantity: string;
  lockedMargin: string;
};

/** Current paired quantities and margin, including the latest completed reduction. */
export function iterateOfflineOpenFuturesLots(db: Pick<Database, 'iterate'>, accountId: string | null = null) {
  return db.iterate<OpenFuturesLot>(
    `WITH position_ids(id) AS (
       SELECT id FROM exchange_futures_fills WHERE ? IS NULL
       UNION ALL SELECT id FROM exchange_futures_fills WHERE buyer = ?
       UNION ALL SELECT id FROM exchange_futures_fills WHERE seller = ?
     )
     SELECT CAST(fill.id AS TEXT) AS fillId, fill.buyer, fill.seller, fill.price AS entryPrice,
         COALESCE(reduction.remaining_quantity, fill.quantity) AS quantity,
         COALESCE(reduction.remaining_margin, fill.margin_per_side) AS lockedMargin
     FROM position_ids JOIN exchange_futures_fills fill USING (id)
     LEFT JOIN exchange_futures_reductions reduction ON reduction.id = (
       SELECT id FROM exchange_futures_reductions WHERE fill_id = fill.id ORDER BY id DESC LIMIT 1
     )
     WHERE COALESCE(reduction.remaining_quantity, fill.quantity) <> '0'
     ORDER BY fill.id`,
    accountId, accountId, accountId,
  );
}
