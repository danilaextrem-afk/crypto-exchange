import { Decimal } from '../src/common/decimal.ts';
import type { Database } from '../src/db/database.ts';
import { checkSpotIntegrity } from '../src/exchange/spot-integrity.ts';
import { isSpotUserAccountId, SpotLedger, SPOT_WITHDRAWAL_RESERVE } from '../src/exchange/spot-ledger.ts';
import { reconcileCustody, type CustodySnapshot } from '../src/funding/custody-reconciliation.ts';
import { readSpotJournalSnapshot } from '../src/integrity/spot-journal-snapshot.ts';
import { assessReserves, buildLiabilityTree, type TreeContext } from '../src/reserves/proof-of-reserves.ts';

/** Offline Spot wallet liabilities against one operator-supplied synthetic custody checkpoint. */
export function reviewSandboxSpotReserves(db: Database, context: TreeContext & { network: string },
  inventory: CustodySnapshot, expectedWallets: readonly string[]) {
  return db.transaction(() => {
    let violations = 0;
    checkSpotIntegrity(db, () => { violations += 1; });
    if (violations !== 0) return { state: 'UNVERIFIED' as const, reason: 'SPOT_RECONCILIATION_FAILED' };

    // Funds reserved for an unresolved payout are still owed. Their ownership is outside this review.
    const ledger = new SpotLedger(db);
    if (ledger.balance({ accountId: SPOT_WITHDRAWAL_RESERVE, bucket: 'AVAILABLE' }, context.asset) !== '0') {
      return { state: 'UNVERIFIED' as const, reason: 'PENDING_PAYOUT_LIABILITIES' };
    }

    const balances = new Map<string, Decimal>();
    let liability = Decimal.ZERO;
    for (const row of db.iterate<{ accountId: string; amount: string }>(
      `SELECT account_id AS accountId, amount FROM exchange_spot_balances
       WHERE asset = ? AND bucket IN ('AVAILABLE', 'LOCKED')`, context.asset,
    )) {
      if (!isSpotUserAccountId(row.accountId)) continue;
      const amount = Decimal.parse(row.amount);
      if (amount.isZero()) continue;
      balances.set(row.accountId, (balances.get(row.accountId) ?? Decimal.ZERO).add(amount));
      liability = liability.add(amount);
    }
    const custody = reconcileCustody(inventory, { network: context.network, asset: context.asset,
      checkpoint: context.checkpoint, customerLiability: liability }, expectedWallets);
    if (custody.state === 'UNVERIFIED') return custody;

    const tree = buildLiabilityTree({ asset: context.asset, decimals: context.decimals, checkpoint: context.checkpoint },
      [...balances].map(([accountId, balance]) => ({ accountId, balance })));
    const journal = readSpotJournalSnapshot(db);
    return {
      ...assessReserves(tree.root, { asset: inventory.asset, checkpoint: inventory.checkpoint,
        reserves: custody.inventory, ledgerLiability: custody.liability }),
      tree,
      journalHead: journal.head,
    };
  }, 'deferred');
}
