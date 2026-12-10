import { Decimal } from '../common/decimal.ts';
import type { Database } from '../db/database.ts';
import { isSpotUserAccountId, SpotLedger } from '../exchange/spot-ledger.ts';
import { isBlocked } from '../custody/operation-gate.ts';
import type { OperationGate } from '../custody/operation-gate.ts';
import type { ChainAdapter } from './chain-adapter.ts';
import { admitsSandboxWithdrawal, requestWithdrawal } from './processing.ts';
import type { SandboxWithdrawalApproval, WithdrawalRules } from './processing.ts';

type AddressRules = Pick<ChainAdapter, 'sandbox' | 'network' | 'isValidAddress'>;
type Intent = Pick<SandboxWithdrawalApproval, 'operationId' | 'asset' | 'address' | 'gross'>;
type Rules = Omit<WithdrawalRules, 'dailyRemaining'> & {
  dailyLimit: Decimal;
  /** Shared UTC-day limit for this asset, across all wallets in the sandbox. */
  globalDailyLimit: Decimal;
};
type Destination = Pick<SandboxWithdrawalApproval, 'wallet' | 'asset' | 'address'>;
export interface SandboxDestinationDecision extends Destination {
  readonly sequence: number;
  readonly decision: 'ALLOW' | 'DENY';
  readonly startsAtMs: number;
  readonly expiresAtMs: number;
}
type Recorded = SandboxWithdrawalApproval & { approvedBy: string | null; admittedAt: number | null; fee: string | null };
type Review = Pick<SandboxWithdrawalApproval, 'decision' | 'expiresAtMs'> & { reviewer: string };
type Held = Intent & { wallet: string; fee: string; status: 'HELD' };
const UTC_DAY_MS = 86_400_000;
const OPERATOR_ID = /^[a-z0-9][a-z0-9_-]{2,63}$/;

function isOperatorId(value: unknown): value is string {
  return typeof value === 'string' && OPERATOR_ID.exec(value)?.[0] === value;
}

/** Admissions for the offline synthetic ledger, with no sender or app wiring. */
export class SandboxSpotWithdrawals {
  private readonly db: Database;
  private readonly chain: AddressRules;
  private readonly now: () => number;
  private readonly ledger: SpotLedger;
  private readonly gate: OperationGate | null;

  /** `gate` is the custody emergency control: while it blocks WITHDRAWAL no new reserve is admitted. */
  constructor(db: Database, chain: AddressRules, now: () => number = Date.now, gate: OperationGate | null = null) {
    if (chain.sandbox !== true || chain.network !== 'sandbox') {
      throw new RangeError('Spot withdrawals require offline sandbox address rules');
    }
    this.db = db;
    this.chain = chain;
    this.now = now;
    this.gate = gate;
    this.ledger = new SpotLedger(db);
  }

  /** Record an immutable decision from the trusted offline approver. */
  recordApproval(approval: SandboxWithdrawalApproval, approver: string): boolean {
    const gross = Decimal.tryParse(approval.gross);
    if (!isOperatorId(approver) || !isSpotUserAccountId(approval.wallet) || !/^[A-Za-z0-9_-]{8,64}$/.test(approval.operationId) ||
        !/^[A-Z0-9]{1,16}$/.test(approval.asset) || !this.chain.isValidAddress(approval.address) ||
        !gross?.isPositive() || gross.toString() !== approval.gross ||
        !['ALLOW', 'DENY'].includes(approval.decision) ||
        !Number.isSafeInteger(approval.expiresAtMs) || approval.expiresAtMs <= 0) {
      throw new RangeError('Invalid sandbox withdrawal approval');
    }
    return this.db.transaction(() => {
      const prior = this.getApproval(approval.operationId);
      if (prior === undefined) {
        this.db.run(
          `INSERT INTO exchange_spot_withdrawal_approvals
           (operation_id, wallet, asset, address, gross, decision, expires_at, approved_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          approval.operationId, approval.wallet, approval.asset, approval.address,
          approval.gross, approval.decision, approval.expiresAtMs, approver,
        );
        return true;
      } else if (prior.approvedBy !== approver || prior.wallet !== approval.wallet || prior.asset !== approval.asset || prior.address !== approval.address ||
                 prior.gross !== approval.gross || prior.decision !== approval.decision || prior.expiresAtMs !== approval.expiresAtMs) {
        throw new Error('Sandbox withdrawal approval conflict');
      }
      return false;
    });
  }

  /** Record an independent offline operator's decision about the exact immutable intent. */
  recordReview(review: SandboxWithdrawalApproval, reviewer: string): void {
    if (!isOperatorId(reviewer) || !['ALLOW', 'DENY'].includes(review.decision) ||
        !Number.isSafeInteger(review.expiresAtMs) || review.expiresAtMs <= 0) {
      throw new RangeError('Invalid sandbox withdrawal review');
    }
    this.db.transaction(() => {
      const approval = this.getApproval(review.operationId);
      if (approval === undefined || approval.approvedBy === null || approval.approvedBy === reviewer ||
          approval.wallet !== review.wallet || approval.asset !== review.asset ||
          approval.address !== review.address || approval.gross !== review.gross) {
        throw new Error('Sandbox withdrawal review does not match an independent approval');
      }
      const prior = this.getReview(review.operationId);
      if (prior !== undefined) {
        if (prior.reviewer === reviewer && prior.decision === review.decision && prior.expiresAtMs === review.expiresAtMs) return;
        throw new Error('Sandbox withdrawal review conflict');
      }
      this.db.run(
        'INSERT INTO exchange_spot_withdrawal_reviews (operation_id, reviewer, decision, expires_at) VALUES (?, ?, ?, ?)',
        review.operationId, reviewer, review.decision, review.expiresAtMs,
      );
    });
  }

  /** Apply a durable decision from the operator's separate offline destination policy. */
  recordDestinationDecision(entry: SandboxDestinationDecision): void {
    if (!isSpotUserAccountId(entry.wallet) || !/^[A-Z0-9]{1,16}$/.test(entry.asset) ||
        !this.chain.isValidAddress(entry.address) || !['ALLOW', 'DENY'].includes(entry.decision) ||
        !Number.isSafeInteger(entry.sequence) || entry.sequence < 1 ||
        !Number.isSafeInteger(entry.startsAtMs) || entry.startsAtMs < 0 ||
        !Number.isSafeInteger(entry.expiresAtMs) || entry.expiresAtMs <= entry.startsAtMs) {
      throw new RangeError('Invalid sandbox destination decision');
    }
    this.db.transaction(() => {
      const current = this.getDestination(entry);
      if (current !== undefined && entry.sequence <= current.sequence) {
        if (entry.sequence === current.sequence && entry.decision === current.decision &&
            entry.startsAtMs === current.startsAtMs && entry.expiresAtMs === current.expiresAtMs) return;
        throw new Error('Sandbox destination decision conflict');
      }
      this.db.run(
        `INSERT INTO exchange_spot_withdrawal_destinations
         (wallet, asset, address, sequence, decision, starts_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        entry.wallet, entry.asset, entry.address, entry.sequence, entry.decision, entry.startsAtMs, entry.expiresAtMs,
      );
    });
  }

  /** The wallet and rules are resolved by trusted offline state, separately from the request. */
  admit(wallet: string, intent: Intent, rules: Rules): Held | null {
    const amount = Decimal.tryParse(intent.gross);
    if (!isSpotUserAccountId(wallet) || amount === null) return null;
    // Fails closed: a frozen or unreadable custody gate admits nothing, including a retry of an earlier admission.
    if (isBlocked(this.gate, 'WITHDRAWAL', { asset: intent.asset, walletId: wallet, network: this.chain.network })) return null;
    return this.db.transaction(() => {
      const approval = this.getApproval(intent.operationId);
      if (approval === undefined) return null;
      const request = { ...intent, amount };
      const admittedAt = approval.admittedAt ?? this.now();
      if (!admitsSandboxWithdrawal(approval, wallet, request, admittedAt)) return null;
      const held = (fee: string): Held => ({
        operationId: intent.operationId, asset: intent.asset, address: intent.address,
        gross: approval.gross, wallet, fee, status: 'HELD',
      });
      if (approval.fee !== null) return held(approval.fee);
      const review = this.getReview(intent.operationId);
      if (approval.approvedBy === null || review?.decision !== 'ALLOW' || review.reviewer === approval.approvedBy ||
          admittedAt >= review.expiresAtMs) return null;
      const destination = this.getDestination({ wallet, asset: intent.asset, address: intent.address });
      if (destination?.decision !== 'ALLOW' || admittedAt < destination.startsAtMs || admittedAt >= destination.expiresAtMs) return null;
      if (!rules.minAmount.isPositive() || rules.maxAmount.lt(rules.minAmount) ||
          !(rules.globalDailyLimit instanceof Decimal) || rules.globalDailyLimit.isNegative() ||
          rules.dailyLimit.isNegative() || rules.fee.isNegative() || Decimal.tryParse(rules.fee.toString()) === null) return null;
      const dayStart = admittedAt - admittedAt % UTC_DAY_MS;
      let walletRemaining = rules.dailyLimit;
      let globalRemaining = rules.globalDailyLimit;
      for (const row of this.db.iterate<{ wallet: string; gross: string }>(
        `SELECT a.wallet, a.gross FROM exchange_spot_withdrawals w JOIN exchange_spot_withdrawal_approvals a USING (operation_id)
         WHERE a.asset = ? AND w.admitted_at >= ?`, intent.asset, dayStart,
      )) {
        const used = Decimal.parse(row.gross);
        globalRemaining = globalRemaining.sub(used);
        if (row.wallet === wallet) walletRemaining = walletRemaining.sub(used);
      }
      const dailyRemaining = walletRemaining.lt(globalRemaining) ? walletRemaining : globalRemaining;
      const freeBalance = Decimal.parse(this.ledger.balance({ accountId: wallet, bucket: 'AVAILABLE' }, intent.asset));
      const { operation } = requestWithdrawal({ ...request, freeBalance }, { ...rules, dailyRemaining }, this.chain);
      if (operation.status !== 'HELD') return null;
      const fee = operation.fee.toString();
      this.db.run('INSERT INTO exchange_spot_withdrawals (operation_id, admitted_at, fee) VALUES (?, ?, ?)',
        operation.operationId, admittedAt, fee);
      this.ledger.reserveSandboxWithdrawal(operation.operationId);
      return held(fee);
    });
  }

  private getDestination(destination: Destination): Pick<SandboxDestinationDecision, 'sequence' | 'decision' | 'startsAtMs' | 'expiresAtMs'> | undefined {
    return this.db.get(
      `SELECT sequence, decision, starts_at AS startsAtMs, expires_at AS expiresAtMs
       FROM exchange_spot_withdrawal_destinations WHERE wallet = ? AND asset = ? AND address = ?
       ORDER BY sequence DESC LIMIT 1`, destination.wallet, destination.asset, destination.address,
    );
  }

  private getReview(operationId: string): Review | undefined {
    return this.db.get<Review>(
      'SELECT reviewer, decision, expires_at AS expiresAtMs FROM exchange_spot_withdrawal_reviews WHERE operation_id = ?',
      operationId,
    );
  }

  private getApproval(operationId: string): Recorded | undefined {
    return this.db.get<Recorded>(
      `SELECT a.operation_id AS operationId, a.wallet, a.asset, a.address, a.gross, a.decision, a.expires_at AS expiresAtMs,
       a.approved_by AS approvedBy, w.admitted_at AS admittedAt, w.fee
       FROM exchange_spot_withdrawal_approvals a LEFT JOIN exchange_spot_withdrawals w USING (operation_id)
       WHERE a.operation_id = ?`, operationId,
    );
  }
}
