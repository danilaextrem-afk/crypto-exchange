/**
 * Phase 12 — the rules of deposit and withdrawal processing, as pure state machines.
 *
 * SANDBOX ONLY. These rules have no HTTP, network or production balance access. Each function
 * takes the stored operation and what was observed, and returns the next operation and effects.
 * The offline Spot deposit service applies deposit effects to synthetic balances only.
 *
 * Properties the tests prove:
 *  - a deposit is credited once, only after `finality` confirmations, and never before;
 *  - a transfer dropped by a reorganization before finality is never credited; after a credit it is
 *    flagged for manual review, not silently reversed;
 *  - a withdrawal holds the funds first, pays once (idempotent by operation id), and releases the
 *    hold only on definite broadcast rejection; uncertainty remains held for review;
 *  - amounts are exact decimals; limits are checked before anything is held.
 */
import { Decimal } from '../common/decimal.ts';
import { BroadcastRejectedError } from './chain-adapter.ts';
import type { BroadcastAssociation, ChainAdapter, ChainTransfer } from './chain-adapter.ts';

/** An exact accounting effect for the caller to apply atomically with the operation. */
export type LedgerEffect =
  | { readonly kind: 'CREDIT'; readonly asset: string; readonly amount: Decimal }
  | { readonly kind: 'HOLD'; readonly asset: string; readonly amount: Decimal }
  | { readonly kind: 'RELEASE'; readonly asset: string; readonly amount: Decimal }
  | { readonly kind: 'SETTLE'; readonly asset: string; readonly amount: Decimal; readonly fee: Decimal };

export type DepositStatus = 'DETECTED' | 'CONFIRMING' | 'CREDITED' | 'DROPPED' | 'REVIEW';

export interface DepositOperation {
  readonly operationId: string;
  readonly txId: string;
  readonly address: string;
  readonly asset: string;
  readonly amount: Decimal;
  readonly status: DepositStatus;
  readonly confirmations: number;
}

export interface Step<T> {
  readonly operation: T;
  readonly effects: readonly LedgerEffect[];
  /** Why nothing happened or why a person must look. */
  readonly note: string | null;
}

export interface DepositRules {
  readonly minAmount: Decimal;
}

/** First sight of a transfer to a known deposit address. */
export function detectDeposit(operationId: string, transfer: ChainTransfer, rules: DepositRules): Step<DepositOperation> | null {
  if (!transfer.canonical || !transfer.amount.isPositive()) return null;
  // Dust below the minimum is recorded nowhere: crediting it would cost more than it is worth.
  if (transfer.amount.lt(rules.minAmount)) return null;
  return { operation: { operationId, txId: transfer.txId, address: transfer.address, asset: transfer.asset, amount: transfer.amount, status: 'DETECTED', confirmations: 0 }, effects: [], note: null };
}

/** The chain was looked at again. */
export function advanceDeposit(op: DepositOperation, transfer: ChainTransfer | null, chain: Pick<ChainAdapter, 'finality'>): Step<DepositOperation> {
  const same = (note: string | null): Step<DepositOperation> => ({ operation: op, effects: [], note });
  if (op.status === 'DROPPED' || op.status === 'REVIEW') return same(null);
  if (transfer !== null && !matchesTransfer(transfer, op.txId, op.asset, op.address, op.amount)) {
    return { operation: { ...op, status: 'REVIEW' }, effects: [], note: 'deposit observation differs from the recorded transfer: manual review' };
  }
  const gone = transfer === null || !transfer.canonical;
  if (op.status === 'CREDITED') {
    // Finality was reached and the user already has the funds. A later disappearance is not undone by a robot.
    if (gone) return { operation: { ...op, status: 'REVIEW' }, effects: [], note: 'the transfer disappeared from the chain AFTER it was credited: manual review' };
    if (!validConfirmationCounts(transfer.confirmations, chain.finality)) {
      return { operation: { ...op, status: 'REVIEW' }, effects: [], note: 'invalid confirmation counts after credit: manual review' };
    }
    if (transfer.confirmations < chain.finality) {
      return { operation: { ...op, status: 'REVIEW', confirmations: transfer.confirmations }, effects: [], note: 'the credited transfer lost finality: manual review' };
    }
    return same(null);
  }
  if (gone) return { operation: { ...op, status: 'DROPPED', confirmations: 0 }, effects: [], note: 'the transfer was dropped by the chain before finality: nothing was credited' };
  if (!validConfirmationCounts(transfer.confirmations, chain.finality)) return same('invalid confirmation counts: nothing was credited');
  if (transfer.confirmations < chain.finality) return { operation: { ...op, status: 'CONFIRMING', confirmations: transfer.confirmations }, effects: [], note: null };
  return { operation: { ...op, status: 'CREDITED', confirmations: transfer.confirmations }, effects: [{ kind: 'CREDIT', asset: op.asset, amount: op.amount }], note: null };
}

export type WithdrawalStatus = 'REQUESTED' | 'HELD' | 'BROADCAST' | 'BROADCAST_UNKNOWN' | 'COMPLETED' | 'REJECTED' | 'FAILED';

export interface WithdrawalOperation {
  readonly operationId: string;
  readonly asset: string;
  readonly address: string;
  /** What leaves the user's balance (the fee is inside it). */
  readonly amount: Decimal;
  readonly fee: Decimal;
  readonly status: WithdrawalStatus;
  readonly txId: string | null;
}

export interface WithdrawalRules {
  readonly minAmount: Decimal;
  readonly maxAmount: Decimal;
  /** Left of the daily allowance for this user and asset. */
  readonly dailyRemaining: Decimal;
  readonly fee: Decimal;
}

export interface WithdrawalRequest {
  readonly operationId: string;
  readonly asset: string;
  readonly address: string;
  readonly amount: Decimal;
  /** The user's free balance of the asset at this moment. */
  readonly freeBalance: Decimal;
}

export interface SandboxWithdrawalApproval {
  readonly wallet: string;
  readonly operationId: string;
  readonly asset: string;
  readonly address: string;
  readonly gross: string;
  readonly decision: string;
  readonly expiresAtMs: number;
}

/**
 * Offline eligibility check only. The caller supplies the acting wallet, clock and unused
 * approval from trusted local state separately from the requested operation. A true result
 * must be rechecked inside the transaction that consumes the approval and reserves funds.
 * Expiry is exclusive. A missing record, invalid clock or mismatched binding denies admission.
 */
export function admitsSandboxWithdrawal(
  approval: SandboxWithdrawalApproval | null | undefined,
  wallet: string,
  intent: Pick<WithdrawalRequest, 'operationId' | 'asset' | 'amount' | 'address'>,
  nowMs: number,
): boolean {
  return approval != null && approval.decision === 'ALLOW' &&
    Number.isSafeInteger(nowMs) && nowMs >= 0 &&
    Number.isSafeInteger(approval.expiresAtMs) && nowMs < approval.expiresAtMs &&
    typeof wallet === 'string' && wallet.trim().length > 0 && approval.wallet === wallet &&
    !!intent.operationId && approval.operationId === intent.operationId &&
    !!intent.asset && approval.asset === intent.asset && !!intent.address && approval.address === intent.address &&
    intent.amount instanceof Decimal && intent.amount.isPositive() && approval.gross === intent.amount.toString();
}

/** Validation and the hold, in one step: either the funds are held or nothing happened. */
export function requestWithdrawal(request: WithdrawalRequest, rules: WithdrawalRules, chain: Pick<ChainAdapter, 'isValidAddress'>): Step<WithdrawalOperation> {
  const base = { operationId: request.operationId, asset: request.asset, address: request.address, amount: request.amount, fee: rules.fee, txId: null };
  const reject = (note: string): Step<WithdrawalOperation> => ({ operation: { ...base, status: 'REJECTED' }, effects: [], note });
  if (rules.minAmount.isNegative() || !rules.maxAmount.isPositive() ||
      rules.minAmount.gt(rules.maxAmount) || rules.dailyRemaining.isNegative() || rules.fee.isNegative()) {
    return reject('invalid withdrawal policy');
  }
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(request.operationId)) return reject('invalid operation id');
  if (!chain.isValidAddress(request.address)) return reject('the address is not valid for this network');
  if (!request.amount.isPositive()) return reject('the amount must be positive');
  if (request.amount.lt(rules.minAmount)) return reject(`the amount is below the minimum ${rules.minAmount.toString()}`);
  if (request.amount.gt(rules.maxAmount)) return reject(`the amount is above the limit ${rules.maxAmount.toString()}`);
  if (request.amount.gt(rules.dailyRemaining)) return reject('the daily limit would be exceeded');
  if (!request.amount.gt(rules.fee)) return reject('the amount does not cover the fee');
  if (request.amount.gt(request.freeBalance)) return reject('not enough free funds');
  return { operation: { ...base, status: 'HELD' }, effects: [{ kind: 'HOLD', asset: request.asset, amount: request.amount }], note: null };
}

// Stored state may be restored or supplied by a local operator: reject invalid monetary
// fields before sending, settling, or releasing funds. Do not automatically repair a hold.
function validWithdrawalAmounts(op: WithdrawalOperation): boolean {
  return op.amount instanceof Decimal && op.fee instanceof Decimal &&
    op.amount.isPositive() && !op.fee.isNegative() && op.amount.gt(op.fee);
}

const INVALID_WITHDRAWAL_NOTE = 'invalid recorded withdrawal amounts: manual review; funds remain held';

/**
 * Sends a held withdrawal. Persist the returned operation before retrying or observing it.
 * A missing acknowledgement is not proof of failure; never retry or release it automatically.
 */
export function broadcastWithdrawal(op: WithdrawalOperation, chain: Pick<ChainAdapter, 'broadcast'>): Step<WithdrawalOperation> {
  const unknownNote = 'broadcast outcome unknown: manual review; funds remain held';
  if (op.status === 'BROADCAST_UNKNOWN') return { operation: op, effects: [], note: unknownNote };
  if (op.status !== 'HELD') return { operation: op, effects: [], note: op.status === 'BROADCAST' || op.status === 'COMPLETED' ? 'already sent' : 'not held' };
  if (!validWithdrawalAmounts(op)) return { operation: op, effects: [], note: INVALID_WITHDRAWAL_NOTE };
  try {
    const { txId } = chain.broadcast(op.operationId, op.asset, op.address, op.amount.sub(op.fee));
    if (typeof txId === 'string' && txId.trim() !== '') {
      return { operation: { ...op, status: 'BROADCAST', txId }, effects: [], note: null };
    }
  } catch (error) {
    if (error instanceof BroadcastRejectedError) {
      return { operation: { ...op, status: 'FAILED' }, effects: [{ kind: 'RELEASE', asset: op.asset, amount: op.amount }], note: 'broadcast definitely rejected; the hold is released' };
    }
  }
  return { operation: { ...op, status: 'BROADCAST_UNKNOWN' }, effects: [], note: unknownNote };
}

/** The chain was looked at again for a sent withdrawal. */
export function advanceWithdrawal(op: WithdrawalOperation, transfer: ChainTransfer | null, chain: Pick<ChainAdapter, 'finality'>): Step<WithdrawalOperation> {
  if (op.status !== 'BROADCAST') return { operation: op, effects: [], note: null };
  if (!validWithdrawalAmounts(op)) return { operation: op, effects: [], note: INVALID_WITHDRAWAL_NOTE };
  if (transfer === null || !transfer.canonical) return { operation: op, effects: [], note: 'not on the chain yet (or dropped): still held, a person decides about a re-send' };
  if (!matchesTransfer(transfer, op.txId, op.asset, op.address, op.amount.sub(op.fee))) {
    return { operation: op, effects: [], note: 'withdrawal observation differs from the recorded transfer: manual review; funds remain held' };
  }
  if (!validConfirmationCounts(transfer.confirmations, chain.finality)) {
    return { operation: op, effects: [], note: 'invalid confirmation counts: funds remain held' };
  }
  if (transfer.confirmations < chain.finality) return { operation: op, effects: [], note: null };
  return { operation: { ...op, status: 'COMPLETED' }, effects: [{ kind: 'SETTLE', asset: op.asset, amount: op.amount, fee: op.fee }], note: null };
}

/**
 * Explicit, read-only review of a persisted ambiguous sandbox broadcast. The adapter must supply
 * its own operation association. A matching amount/address alone is not evidence. Persist the
 * returned operation and any effects atomically, starting from the current stored operation.
 */
export function reviewUnknownWithdrawal(
  op: WithdrawalOperation,
  chain: Pick<ChainAdapter, 'sandbox' | 'getBroadcastAssociation' | 'getTransfer' | 'finality'>,
): Step<WithdrawalOperation> {
  const same = (note: string | null): Step<WithdrawalOperation> => ({ operation: op, effects: [], note });
  if (op.status !== 'BROADCAST_UNKNOWN') return same(null);
  if (!validWithdrawalAmounts(op)) return same(INVALID_WITHDRAWAL_NOTE);
  if (!chain.sandbox) return same('review requires the sandbox adapter: funds remain held');
  let proof: BroadcastAssociation | null;
  let transfer: ChainTransfer | null;
  try {
    proof = chain.getBroadcastAssociation(op.operationId);
    if (proof === null || proof.operationId !== op.operationId || typeof proof.txId !== 'string' || proof.txId.trim() === '' ||
        (op.txId !== null && op.txId !== proof.txId)) {
      return same('missing or conflicting broadcast association: funds remain held');
    }
    transfer = chain.getTransfer(proof.txId);
  } catch {
    return same('sandbox evidence unavailable: funds remain held');
  }
  if (transfer === null || !transfer.canonical || !matchesTransfer(transfer, proof.txId, op.asset, op.address, op.amount.sub(op.fee)) ||
      !validConfirmationCounts(transfer.confirmations, chain.finality)) {
    return same('missing or conflicting transfer observation: funds remain held');
  }
  return advanceWithdrawal({ ...op, status: 'BROADCAST', txId: proof.txId }, transfer, chain);
}

function matchesTransfer(transfer: ChainTransfer, txId: string | null, asset: string, address: string, amount: Decimal): boolean {
  return txId !== null && transfer.txId === txId && transfer.asset === asset && transfer.address === address && transfer.amount.eq(amount);
}

function validConfirmationCounts(confirmations: number, finality: number): boolean {
  return Number.isSafeInteger(confirmations) && confirmations >= 0 && Number.isSafeInteger(finality) && finality > 0;
}

/** Sum of what a list of effects does to free and held funds — used by the tests to prove conservation. */
export function applyEffects(start: { free: Decimal; held: Decimal }, effects: readonly LedgerEffect[]): { free: Decimal; held: Decimal; paidOut: Decimal; fees: Decimal } {
  let { free, held } = start;
  let paidOut = Decimal.ZERO;
  let fees = Decimal.ZERO;
  for (const e of effects) {
    if (e.kind === 'CREDIT') free = free.add(e.amount);
    else if (e.kind === 'HOLD') {
      free = free.sub(e.amount);
      held = held.add(e.amount);
    } else if (e.kind === 'RELEASE') {
      free = free.add(e.amount);
      held = held.sub(e.amount);
    } else {
      held = held.sub(e.amount);
      paidOut = paidOut.add(e.amount.sub(e.fee));
      fees = fees.add(e.fee);
    }
  }
  return { free, held, paidOut, fees };
}
