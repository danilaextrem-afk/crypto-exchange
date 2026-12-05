import { Decimal } from '../common/decimal.ts';
import type { Database } from '../db/database.ts';

type WalletBucket = 'AVAILABLE' | 'ORDER_LOCK' | 'POSITION_LOCK';
type Bucket = WalletBucket | 'ISSUANCE' | 'FEES';
type Address = { accountId: string; bucket: Bucket };
export type FuturesPosting = { from: Address; to: Address; amount: Decimal };
type BalanceRow = { accountId: string; bucket: Bucket; amount: string };
type JournalRow = { fromAccount: string; fromBucket: Bucket; toAccount: string; toBucket: Bucket; amount: string };

export function isFuturesWallet(value: string): boolean {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 &&
    value.trim() === value && !value.startsWith('@') && !/[\u0000-\u001f\u007f]/.test(value);
}

/** Separate double-entry books for the single offline contract's synthetic USDT. */
export class FuturesCollateral {
  private readonly db: Database;
  private readonly quoteScale: number;

  constructor(db: Database, quoteScale: number) {
    this.db = db;
    this.quoteScale = quoteScale;
  }

  balance(accountId: string, bucket: WalletBucket): Decimal {
    return this.read({ accountId, bucket });
  }

  fees(): Decimal {
    return this.read({ accountId: '@fees', bucket: 'FEES' });
  }

  issue(reference: string, accountId: string, value: string): void {
    const amount = Decimal.tryParse(value);
    if (!isFuturesWallet(reference) || !isFuturesWallet(accountId) ||
        amount === null || !amount.isPositive() || amount.scale > this.quoteScale) {
      throw new RangeError('Invalid synthetic futures issuance');
    }
    this.db.transaction(() => {
      const key = `issue:${reference}`;
      const prior = this.db.get<{ accountId: string; amount: string }>(
        'SELECT to_account AS accountId, amount FROM exchange_futures_journal WHERE reference = ? AND line = 0', key,
      );
      if (prior !== undefined) {
        if (prior.accountId !== accountId || prior.amount !== amount.toString()) throw new Error('Futures issuance reference conflict');
        return;
      }
      this.post(key, [{
        from: { accountId: '@sandbox', bucket: 'ISSUANCE' },
        to: { accountId, bucket: 'AVAILABLE' },
        amount,
      }]);
    });
  }

  settle(sequence: string, postings: readonly FuturesPosting[]): void {
    if (postings.some(({ from }) => from.bucket === 'ISSUANCE')) throw new RangeError('Settlement cannot issue collateral');
    this.post(`command:${sequence}`, postings);
  }

  reduce(operationId: string, postings: readonly FuturesPosting[]): void {
    if (postings.some(({ from, to }) => from.bucket !== 'POSITION_LOCK' || to.bucket !== 'AVAILABLE' ||
        !isFuturesWallet(from.accountId) || !isFuturesWallet(to.accountId))) {
      throw new RangeError('Reduction must release existing isolated collateral');
    }
    this.post(`reduction:${operationId}`, postings);
  }

  fund(epochId: string, postings: readonly FuturesPosting[]): void {
    if (postings.some(({ from, to }) => from.bucket !== 'AVAILABLE' || to.bucket !== 'AVAILABLE' ||
        !isFuturesWallet(from.accountId) || !isFuturesWallet(to.accountId))) {
      throw new RangeError('Funding must transfer existing available collateral');
    }
    this.post(`funding:${epochId}`, postings);
  }

  reconcile(): string[] {
    const errors: string[] = [];
    const expected = new Map<string, Decimal>();
    const add = (accountId: string, bucket: Bucket, amount: Decimal) => {
      const key = JSON.stringify([accountId, bucket]);
      expected.set(key, (expected.get(key) ?? Decimal.ZERO).add(amount));
    };
    for (const row of this.db.iterate<JournalRow>(
      `SELECT from_account AS fromAccount, from_bucket AS fromBucket,
         to_account AS toAccount, to_bucket AS toBucket, amount FROM exchange_futures_journal`,
    )) {
      const amount = Decimal.parse(row.amount);
      if (!amount.isPositive() || amount.scale > this.quoteScale) errors.push('Invalid futures journal amount');
      add(row.fromAccount, row.fromBucket, amount.neg());
      add(row.toAccount, row.toBucket, amount);
    }
    for (const row of this.db.iterate<BalanceRow>('SELECT account_id AS accountId, bucket, amount FROM exchange_futures_balances')) {
      const amount = Decimal.parse(row.amount);
      if (row.bucket === 'ISSUANCE' ? amount.isPositive() : amount.isNegative()) {
        errors.push(`Invalid futures balance sign for ${row.accountId} ${row.bucket}`);
      }
      add(row.accountId, row.bucket, amount.neg());
    }
    for (const [key, difference] of expected) if (!difference.isZero()) errors.push(`Futures journal mismatch for ${key}`);
    return errors;
  }

  private post(reference: string, postings: readonly FuturesPosting[]): void {
    this.db.transaction(() => {
      postings.forEach(({ from, to, amount }, line) => {
        if (!amount.isPositive() || amount.scale > this.quoteScale ||
            (from.accountId === to.accountId && from.bucket === to.bucket) ||
            to.bucket === 'ISSUANCE' || from.bucket === 'FEES') throw new RangeError('Invalid futures posting');
        const debited = this.read(from).sub(amount);
        if (from.bucket !== 'ISSUANCE' && debited.isNegative()) throw new Error('Futures collateral would become negative');
        this.save(from, debited);
        this.save(to, this.read(to).add(amount));
        this.db.run(
          'INSERT INTO exchange_futures_journal VALUES (?, ?, ?, ?, ?, ?, ?)',
          reference, line, from.accountId, from.bucket, to.accountId, to.bucket, amount.toString(),
        );
      });
    });
  }

  private read({ accountId, bucket }: Address): Decimal {
    const record = this.db.get<{ amount: string }>(
      'SELECT amount FROM exchange_futures_balances WHERE account_id = ? AND bucket = ?', accountId, bucket,
    );
    return record === undefined ? Decimal.ZERO : Decimal.parse(record.amount);
  }

  private save({ accountId, bucket }: Address, amount: Decimal): void {
    const value = amount.toString();
    Decimal.parse(value);
    this.db.run(
      `INSERT INTO exchange_futures_balances VALUES (?, ?, ?)
       ON CONFLICT(account_id, bucket) DO UPDATE SET amount = excluded.amount`,
      accountId, bucket, value,
    );
  }
}
