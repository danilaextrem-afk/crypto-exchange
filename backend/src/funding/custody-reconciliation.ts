import { Decimal } from '../common/decimal.ts';

export interface CustodyBalance {
  readonly walletId: string;
  readonly finalizedAmount: Decimal;
}

export interface CustodySnapshot {
  readonly network: string;
  readonly asset: string;
  readonly checkpoint: string;
  readonly balances: readonly CustodyBalance[];
}

export interface LiabilitySnapshot {
  readonly network: string;
  readonly asset: string;
  /** Checkpoint where the journal was reconciled with the chain observations. */
  readonly checkpoint: string;
  readonly customerLiability: Decimal;
}

export type CustodyReconciliation =
  | { readonly state: 'UNVERIFIED'; readonly reason: 'CHECKPOINT_MISMATCH' | 'INCOMPLETE_INVENTORY' | 'INVALID_AMOUNT' }
  | { readonly state: 'MATCHED' | 'DEFICIT' | 'SURPLUS'; readonly inventory: Decimal; readonly liability: Decimal; readonly difference: Decimal };

/** Read-only reconciliation of finalized inputs for one network and asset. */
export function reconcileCustody(snapshot: CustodySnapshot, ledger: LiabilitySnapshot, expectedWallets: readonly string[]): CustodyReconciliation {
  if (!snapshot.network || !snapshot.asset || !snapshot.checkpoint || snapshot.checkpoint !== ledger.checkpoint ||
      snapshot.network !== ledger.network || snapshot.asset !== ledger.asset) {
    return { state: 'UNVERIFIED', reason: 'CHECKPOINT_MISMATCH' };
  }

  const pending = new Set(expectedWallets);
  if (pending.size === 0 || pending.size !== expectedWallets.length || pending.has('')) {
    return { state: 'UNVERIFIED', reason: 'INCOMPLETE_INVENTORY' };
  }

  if (ledger.customerLiability.lt(Decimal.ZERO)) return { state: 'UNVERIFIED', reason: 'INVALID_AMOUNT' };
  let inventory = Decimal.ZERO;
  for (const balance of snapshot.balances) {
    if (!pending.delete(balance.walletId)) return { state: 'UNVERIFIED', reason: 'INCOMPLETE_INVENTORY' };
    if (balance.finalizedAmount.lt(Decimal.ZERO)) return { state: 'UNVERIFIED', reason: 'INVALID_AMOUNT' };
    inventory = inventory.add(balance.finalizedAmount);
  }
  if (pending.size !== 0) return { state: 'UNVERIFIED', reason: 'INCOMPLETE_INVENTORY' };

  const difference = inventory.sub(ledger.customerLiability);
  return {
    state: difference.eq(Decimal.ZERO) ? 'MATCHED' : difference.isPositive() ? 'SURPLUS' : 'DEFICIT',
    inventory,
    liability: ledger.customerLiability,
    difference,
  };
}
