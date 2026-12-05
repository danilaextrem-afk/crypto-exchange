import { Decimal } from '../common/decimal.ts';
import type { Database } from '../db/database.ts';
import { SPOT_FEE_ACCOUNT } from './spot-fees.ts';

export const SPOT_WITHDRAWAL_RESERVE = '@sandbox-withdrawal-reserve';
export const SPOT_WITHDRAWAL_PAYOUT = '@sandbox-withdrawal-payout';
export const SPOT_WITHDRAWAL_FEE = '@sandbox-withdrawal-fee';
export const SPOT_WITHDRAWAL_HOLD_PREFIX = 'sandbox-withdrawal-hold:';
export const SPOT_WITHDRAWAL_SETTLE_PREFIX = 'sandbox-withdrawal-settle:';
const WITHDRAWAL_ACCOUNTS: ReadonlySet<string> =
  new Set([SPOT_WITHDRAWAL_RESERVE, SPOT_WITHDRAWAL_PAYOUT, SPOT_WITHDRAWAL_FEE]);

function isWithdrawalReference(reference: string): boolean {
  return reference.startsWith(SPOT_WITHDRAWAL_HOLD_PREFIX) || reference.startsWith(SPOT_WITHDRAWAL_SETTLE_PREFIX);
}

export type SpotBalance = {
  accountId: string;
  bucket: 'AVAILABLE' | 'LOCKED';
};

type LedgerAccount = SpotBalance | { accountId: '@sandbox'; bucket: 'ISSUANCE' };
type JournalRow = {
  asset: string;
  from_account: string;
  from_bucket: LedgerAccount['bucket'];
  to_account: string;
  to_bucket: LedgerAccount['bucket'];
  amount: string;
};
type Transfer = { asset: string; from: LedgerAccount; to: LedgerAccount; amount: string };

export class SpotInsufficientFunds extends Error {
  constructor() {
    super('Insufficient spot funds');
    this.name = 'SpotInsufficientFunds';
  }
}

/** Independent sandbox books. Each journal row records equal and opposite legs in one asset. */
export class SpotLedger {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  balance(account: SpotBalance, asset: string): string {
    return this.read(account, asset).toString();
  }

  /** Fixture funding used by tests and the local sandbox registration hook. */
  issueSandbox(reference: string, accountId: string, asset: string, amount: string): void {
    if (accountId === SPOT_FEE_ACCOUNT) throw new RangeError('Spot fees must come from settlement');
    if (WITHDRAWAL_ACCOUNTS.has(accountId) || isWithdrawalReference(reference)) {
      throw new RangeError('Spot withdrawal reserves require a held operation');
    }
    this.post(reference, [{
      asset, amount,
      from: { accountId: '@sandbox', bucket: 'ISSUANCE' },
      to: { accountId, bucket: 'AVAILABLE' },
    }]);
  }

  /** Repeat the same reference and canonical postings to replay a committed batch. */
  postBatch(reference: string, transfers: readonly { asset: string; from: SpotBalance; to: SpotBalance; amount: string }[]): void {
    if (isWithdrawalReference(reference)) throw new RangeError('Spot withdrawal reserves require a held operation');
    for (const { from, to } of transfers) {
      if (!isUserBucket(from.bucket) || !isUserBucket(to.bucket)) {
        throw new RangeError('Issuance requires sandbox funding');
      }
      if (from.accountId === SPOT_FEE_ACCOUNT) throw new RangeError('Spot fee account cannot be debited');
      if (WITHDRAWAL_ACCOUNTS.has(from.accountId) || WITHDRAWAL_ACCOUNTS.has(to.accountId)) {
        throw new RangeError('Spot withdrawal reserves require a held operation');
      }
    }
    this.post(reference, transfers);
  }

  /** Called with an admitted operation inside the same transaction that records the hold. */
  reserveSandboxWithdrawal(operationId: string): void {
    this.db.transaction(() => {
      const approval = this.db.get<{ wallet: string; asset: string; gross: string }>(
        `SELECT a.wallet, a.asset, a.gross
         FROM exchange_spot_withdrawals w JOIN exchange_spot_withdrawal_approvals a USING (operation_id)
         WHERE w.operation_id = ? AND a.decision = 'ALLOW' AND w.admitted_at < a.expires_at`, operationId,
      );
      if (approval === undefined || !isSpotUserAccountId(approval.wallet)) {
        throw new RangeError('Spot withdrawal reserve requires an admitted wallet operation');
      }
      this.post(SPOT_WITHDRAWAL_HOLD_PREFIX + operationId, [{
        asset: approval.asset, amount: approval.gross,
        from: { accountId: approval.wallet, bucket: 'AVAILABLE' },
        to: { accountId: SPOT_WITHDRAWAL_RESERVE, bucket: 'AVAILABLE' },
      }]);
    });
  }

  /** Post a proven settlement in the same transaction that records completion. */
  settleSandboxWithdrawal(operationId: string): void {
    this.db.transaction(() => {
      const completed = this.db.get<{ asset: string; gross: string; fee: string }>(
        `SELECT a.asset, a.gross, w.fee FROM exchange_spot_withdrawal_dispatch d
         JOIN exchange_spot_withdrawals w USING (operation_id) JOIN exchange_spot_withdrawal_approvals a USING (operation_id)
         WHERE d.operation_id = ? AND d.status = 'COMPLETED'`, operationId,
      );
      if (completed === undefined) throw new RangeError('Spot settlement requires a completed withdrawal');
      const gross = Decimal.parse(completed.gross);
      const fee = Decimal.parse(completed.fee);
      if (fee.isNegative() || !gross.gt(fee)) throw new RangeError('Invalid Spot withdrawal settlement amounts');
      const from = { accountId: SPOT_WITHDRAWAL_RESERVE, bucket: 'AVAILABLE' } as const;
      const transfers: Transfer[] = [{
        asset: completed.asset, from, to: { accountId: SPOT_WITHDRAWAL_PAYOUT, bucket: 'AVAILABLE' },
        amount: gross.sub(fee).toString(),
      }];
      if (fee.isPositive()) transfers.push({
        asset: completed.asset, from, to: { accountId: SPOT_WITHDRAWAL_FEE, bucket: 'AVAILABLE' }, amount: fee.toString(),
      });
      this.post(SPOT_WITHDRAWAL_SETTLE_PREFIX + operationId, transfers);
    });
  }

  /** Replay the journal and report every discrepancy against the stored balances. */
  reconcile(): { accountId: string; asset: string; bucket: string; expected: string; actual: string }[] {
    return this.db.transaction(() => {
      const balances = new Map<string, { accountId: string; asset: string; bucket: string; expected: Decimal; actual: Decimal }>();
      const entry = (accountId: string, asset: string, bucket: string) => {
        const key = JSON.stringify([accountId, asset, bucket]);
        let value = balances.get(key);
        if (value === undefined) {
          value = { accountId, asset, bucket, expected: Decimal.ZERO, actual: Decimal.ZERO };
          balances.set(key, value);
        }
        return value;
      };
      for (const row of this.db.all<JournalRow>('SELECT asset, from_account, from_bucket, to_account, to_bucket, amount FROM exchange_spot_journal')) {
        const amount = Decimal.parse(row.amount);
        // Matching projections alone do not prove that a journal posting is valid.
        if (!amount.isPositive()) throw new RangeError('Nonpositive spot journal amount');
        const from = entry(row.from_account, row.asset, row.from_bucket);
        const to = entry(row.to_account, row.asset, row.to_bucket);
        from.expected = from.expected.sub(amount);
        to.expected = to.expected.add(amount);
      }
      for (const row of this.db.all<{ account_id: string; asset: string; bucket: string; amount: string }>(
        'SELECT account_id, asset, bucket, amount FROM exchange_spot_balances',
      )) {
        const amount = Decimal.parse(row.amount);
        // Issuance is the synthetic contra-account; all customer/fee balances must be nonnegative.
        if (row.bucket === 'ISSUANCE' ? amount.isPositive() : amount.isNegative()) {
          throw new RangeError('Invalid spot balance sign');
        }
        entry(row.account_id, row.asset, row.bucket).actual = amount;
      }
      return [...balances.values()].filter(({ expected, actual }) => !expected.eq(actual))
        .map(({ expected, actual, ...account }) => ({ ...account, expected: expected.toString(), actual: actual.toString() }));
    });
  }

  private post(reference: string, transfers: readonly Transfer[]): void {
    if (reference.length === 0 || reference.length > 160 || transfers.length === 0) throw new RangeError('Invalid journal batch');
    const rows = transfers.map(({ asset, from, to, amount }): JournalRow => {
      const quantity = Decimal.parse(amount);
      if (!quantity.isPositive() || !/^[A-Z0-9]{1,16}$/.test(asset) ||
          !validAccount(from) || !validAccount(to) || to.bucket === 'ISSUANCE' ||
          (from.accountId === to.accountId && from.bucket === to.bucket)) {
        throw new RangeError('Invalid spot journal transfer');
      }
      return { asset, from_account: from.accountId, from_bucket: from.bucket,
        to_account: to.accountId, to_bucket: to.bucket, amount: quantity.toString() };
    });
    this.db.transaction(() => {
      const existing = this.db.all<JournalRow>(
        'SELECT asset, from_account, from_bucket, to_account, to_bucket, amount FROM exchange_spot_journal WHERE reference = ? ORDER BY line',
        reference,
      );
      if (existing.length > 0) {
        if (JSON.stringify(existing) !== JSON.stringify(rows)) throw new Error('Spot journal reference conflict');
        return;
      }
      rows.forEach((row, line) => {
        const from = { accountId: row.from_account, bucket: row.from_bucket } as LedgerAccount;
        const to = { accountId: row.to_account, bucket: row.to_bucket } as LedgerAccount;
        const amount = Decimal.parse(row.amount);
        const debit = this.read(from, row.asset).sub(amount);
        if (from.bucket !== 'ISSUANCE' && debit.isNegative()) throw new SpotInsufficientFunds();
        this.save(from, row.asset, debit);
        this.save(to, row.asset, this.read(to, row.asset).add(amount));
        this.db.run(
          'INSERT INTO exchange_spot_journal VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          reference, line, row.asset, row.from_account, row.from_bucket, row.to_account, row.to_bucket, row.amount,
        );
      });
    });
  }

  private read(account: LedgerAccount, asset: string): Decimal {
    const row = this.db.get<{ amount: string }>(
      'SELECT amount FROM exchange_spot_balances WHERE account_id = ? AND asset = ? AND bucket = ?',
      account.accountId, asset, account.bucket,
    );
    return row === undefined ? Decimal.ZERO : Decimal.parse(row.amount);
  }

  private save(account: LedgerAccount, asset: string, balance: Decimal): void {
    const amount = balance.toString();
    // Keep persisted values within the Decimal parser's exact range.
    Decimal.parse(amount);
    this.db.run(
      'INSERT INTO exchange_spot_balances VALUES (?, ?, ?, ?) ON CONFLICT(account_id, asset, bucket) DO UPDATE SET amount = excluded.amount',
      account.accountId, asset, account.bucket, amount,
    );
  }
}

function validAccount(account: LedgerAccount): boolean {
  if (account.bucket === 'ISSUANCE') return account.accountId === '@sandbox';
  if (account.accountId === SPOT_FEE_ACCOUNT || WITHDRAWAL_ACCOUNTS.has(account.accountId)) {
    return account.bucket === 'AVAILABLE';
  }
  return isUserBucket(account.bucket) && isSpotUserAccountId(account.accountId);
}

export function isSpotUserAccountId(accountId: string): boolean {
  return typeof accountId === 'string' && accountId.length > 0 && accountId.length <= 128 &&
    !accountId.startsWith('@') && accountId.trim() === accountId;
}

function isUserBucket(bucket: string): bucket is SpotBalance['bucket'] {
  return bucket === 'AVAILABLE' || bucket === 'LOCKED';
}
