import { Decimal } from '../common/decimal.ts';
import type { Database } from '../db/database.ts';

type WalletBucket = 'AVAILABLE' | 'ORDER_LOCK' | 'POSITION_LOCK';
type Bucket = WalletBucket | 'ISSUANCE' | 'FEES';
type Address = { accountId: string; bucket: Bucket };
export type FuturesPosting = { from: Address; to: Address; amount: Decimal };
type BalanceRow = { accountId: string; bucket: Bucket; amount: string };
type JournalRow = { fromAccount: string; fromBucket: Bucket; toAccount: string; toBucket: Bucket; amount: string };
const INSURANCE = { accountId: '@insurance', bucket: 'AVAILABLE' } as const;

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
    if (postings.some(({ from, to }) => from.bucket === 'ISSUANCE' || from.accountId === INSURANCE.accountId ||
        to.accountId === INSURANCE.accountId)) throw new RangeError('Settlement cannot issue collateral or use the insurance reserve');
    this.post(`command:${sequence}`, postings);
  }

  insuranceBalance(): Decimal {
    return this.read(INSURANCE);
  }

  contributeInsurance(reference: string, accountId: string, amount: Decimal): void {
    if (!isFuturesWallet(reference) || !isFuturesWallet(accountId) || !amount.isPositive() || amount.scale > this.quoteScale) {
      throw new RangeError('Invalid synthetic insurance contribution');
    }
    this.db.transaction(() => {
      const key = 'insurance:' + reference;
      const prior = this.db.get<{ accountId: string; amount: string }>(
        'SELECT from_account AS accountId, amount FROM exchange_futures_journal WHERE reference = ? AND line = 0', key,
      );
      if (prior !== undefined) {
        if (prior.accountId !== accountId || prior.amount !== amount.toString()) throw new Error('Insurance contribution reference conflict');
        return;
      }
      this.post(key, [{ from: { accountId, bucket: 'AVAILABLE' }, to: INSURANCE, amount }]);
    });
  }

  reduce(operationId: string, postings: readonly FuturesPosting[], insurance?: { wallet: string; amount: Decimal }): void {
    if (postings.some(({ from, to }) => from.bucket !== 'POSITION_LOCK' || to.bucket !== 'AVAILABLE' ||
        !isFuturesWallet(from.accountId) || !isFuturesWallet(to.accountId))) {
      throw new RangeError('Reduction must release existing isolated collateral');
    }
    if (insurance === undefined) {
      this.post(`reduction:${operationId}`, postings);
      return;
    }
    if (!operationId.startsWith('@risk:liquidation:') || !isFuturesWallet(insurance.wallet)) {
      throw new RangeError('Synthetic insurance requires a liquidation');
    }
    this.post(`reduction:${operationId}`, [...postings,
      { from: INSURANCE, to: { accountId: insurance.wallet, bucket: 'AVAILABLE' }, amount: insurance.amount },
    ]);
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
    if (this.db.get("SELECT 1 FROM pragma_table_xinfo('exchange_futures_risk_exits') WHERE name = 'insurance_paid'")) {
      if (this.db.get(`SELECT 1 FROM exchange_futures_risk_exits e
        LEFT JOIN exchange_futures_journal j ON j.reference = 'reduction:' || e.operation_id AND j.from_account = '@insurance'
        GROUP BY e.operation_id HAVING COUNT(j.line) <> (e.insurance_paid <> '0')
          OR (e.insurance_paid <> '0' AND (e.trigger <> 'LIQUIDATION' OR MAX(j.amount) IS NOT e.insurance_paid))
        LIMIT 1`)) errors.push('Futures insurance receipts differ from the journal');
      if (this.db.get(`SELECT 1 FROM exchange_futures_journal j
        LEFT JOIN exchange_futures_risk_exits e ON j.reference = 'reduction:' || e.operation_id AND e.trigger = 'LIQUIDATION'
        LEFT JOIN exchange_futures_reductions r ON r.operation_id = e.operation_id
        LEFT JOIN exchange_futures_fills fill ON fill.id = r.fill_id
        WHERE j.from_account = '@insurance' AND (e.operation_id IS NULL OR j.from_bucket <> 'AVAILABLE'
          OR j.to_bucket <> 'AVAILABLE' OR j.to_account IS NOT
            CASE WHEN r.long_pnl LIKE '-%' THEN fill.seller ELSE fill.buyer END) LIMIT 1`)) {
        errors.push('Futures insurance posting has no authorized liquidation');
      }
      if (this.db.get(`SELECT 1 FROM exchange_futures_schedule s
        LEFT JOIN exchange_futures_funding_epochs e ON e.epoch_id = '@schedule:' || s.last_funded_slot
        WHERE s.last_funded_slot IS NOT NULL AND (s.last_funded_slot % s.funding_interval_ms <> 0 OR e.rate_percent IS NOT s.funding_rate)
        LIMIT 1`)) errors.push('Futures scheduled funding receipt is missing or inconsistent');
      if (this.db.get(`SELECT 1 FROM exchange_futures_funding_epochs e
        LEFT JOIN exchange_futures_schedule s ON s.slot = 1
        WHERE e.epoch_id GLOB '@schedule:*' AND (s.slot IS NULL OR e.scheduled_observed_at IS NULL
          OR e.scheduled_trade_sequences IS NULL OR json_array_length(e.scheduled_trade_sequences) NOT BETWEEN 3 AND 15
          OR e.epoch_id <> ('@schedule:' || (e.scheduled_observed_at - e.scheduled_observed_at % s.funding_interval_ms)))
        LIMIT 1`)) errors.push('Futures scheduled funding observation is missing or inconsistent');
    }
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
