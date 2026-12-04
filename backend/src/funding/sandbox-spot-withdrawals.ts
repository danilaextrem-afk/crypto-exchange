import { Decimal } from '../common/decimal.ts';
import type { Database } from '../db/database.ts';
import { isSpotUserAccountId, SpotLedger } from '../exchange/spot-ledger.ts';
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
type Recorded = SandboxWithdrawalApproval & { admittedAt: number | null; fee: string | null };
type Held = Intent & { wallet: string; fee: string; status: 'HELD' };
const UTC_DAY_MS = 86_400_000;

/** Admissions for the offline synthetic ledger, with no sender or app wiring. */
export class SandboxSpotWithdrawals {
  private readonly db: Database;
  private readonly chain: AddressRules;
  private readonly now: () => number;
  private readonly ledger: SpotLedger;

  constructor(db: Database, chain: AddressRules, now: () => number = Date.now) {
    if (chain.sandbox !== true || chain.network !== 'sandbox') {
      throw new RangeError('Spot withdrawals require offline sandbox address rules');
    }
    this.db = db;
    this.chain = chain;
    this.now = now;
    this.ledger = new SpotLedger(db);
  }

  /** Record an immutable decision from the trusted offline approver. */
  recordApproval(approval: SandboxWithdrawalApproval): void {
    const gross = Decimal.tryParse(approval.gross);
    if (!isSpotUserAccountId(approval.wallet) || !/^[A-Za-z0-9_-]{8,64}$/.test(approval.operationId) ||
        !/^[A-Z0-9]{1,16}$/.test(approval.asset) || !this.chain.isValidAddress(approval.address) ||
        !gross?.isPositive() || gross.toString() !== approval.gross ||
        !['ALLOW', 'DENY'].includes(approval.decision) ||
        !Number.isSafeInteger(approval.expiresAtMs) || approval.expiresAtMs <= 0) {
      throw new RangeError('Invalid sandbox withdrawal approval');
    }
    this.db.transaction(() => {
      const prior = this.getApproval(approval.operationId);
      if (prior === undefined) {
        this.db.run(
          `INSERT INTO exchange_spot_withdrawal_approvals
           (operation_id, wallet, asset, address, gross, decision, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          approval.operationId, approval.wallet, approval.asset, approval.address,
          approval.gross, approval.decision, approval.expiresAtMs,
        );
      } else if (prior.wallet !== approval.wallet || prior.asset !== approval.asset || prior.address !== approval.address ||
                 prior.gross !== approval.gross || prior.decision !== approval.decision || prior.expiresAtMs !== approval.expiresAtMs) {
        throw new Error('Sandbox withdrawal approval conflict');
      }
    });
  }

  /** The wallet and rules are resolved by trusted offline state, separately from the request. */
  admit(wallet: string, intent: Intent, rules: Rules): Held | null {
    const amount = Decimal.tryParse(intent.gross);
    if (!isSpotUserAccountId(wallet) || amount === null) return null;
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

  private getApproval(operationId: string): Recorded | undefined {
    return this.db.get<Recorded>(
      `SELECT a.operation_id AS operationId, a.wallet, a.asset, a.address, a.gross, a.decision, a.expires_at AS expiresAtMs,
       w.admitted_at AS admittedAt, w.fee
       FROM exchange_spot_withdrawal_approvals a LEFT JOIN exchange_spot_withdrawals w USING (operation_id)
       WHERE a.operation_id = ?`, operationId,
    );
  }
}
