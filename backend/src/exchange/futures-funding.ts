import { Decimal, minDecimal } from '../common/decimal.ts';
import type { Database } from '../db/database.ts';
import { FuturesCollateral, isFuturesWallet } from './futures-collateral.ts';
import type { FuturesPosting } from './futures-collateral.ts';

type WalletPayment = { accountId: string; amount: string };
type Reference = { fillId: string; price: string };
type FundingRow = Reference & { ratePercent: string; payments: string };
type Lot = { buyer: string; seller: string; quantity: string };
type WalletDelta = { accountId: string; amount: Decimal };

export type OfflineFundingResult =
  | { state: 'UNAVAILABLE'; reason: 'NO_COMMITTED_FILL' }
  | {
    state: 'SETTLED';
    epochId: string;
    ratePercent: string;
    observedReference: Reference;
    payments: WalletPayment[];
    replayed: boolean;
  };

// The trusted offline caller supplies an explicit rate in percentage points.
const MAX_ABSOLUTE_RATE_PERCENT = Decimal.ONE;

/** Explicitly invoked offline epoch runner. Rates are never inferred and epochs are unscheduled. */
export class SandboxFuturesFunding {
  private readonly db: Database;
  private readonly collateral: FuturesCollateral;
  private readonly quoteScale: number;

  constructor(db: Database) {
    const stored = db.get<{ quoteScale: number }>(
      "SELECT json_extract(rules, '$.quoteScale') AS quoteScale FROM exchange_futures_rules WHERE id = 1",
    );
    if (stored === undefined || !Number.isInteger(stored.quoteScale) || stored.quoteScale < 0 || stored.quoteScale > 12) {
      throw new Error('Offline futures contract is not configured');
    }
    this.db = db;
    this.quoteScale = stored.quoteScale;
    this.collateral = new FuturesCollateral(db, this.quoteScale);
  }

  settle(epochId: string, ratePercent: string): OfflineFundingResult {
    const rate = Decimal.tryParse(ratePercent);
    if (!isFuturesWallet(epochId) || rate === null || rate.abs().gt(MAX_ABSOLUTE_RATE_PERCENT)) {
      throw new RangeError('Invalid offline futures funding epoch or rate');
    }
    return this.db.transaction(() => {
      const prior = this.db.get<FundingRow>(
        `SELECT CAST(reference_fill_id AS TEXT) AS fillId, reference_price AS price,
          rate_percent AS ratePercent, net_payments AS payments FROM exchange_futures_funding_epochs WHERE epoch_id = ?`, epochId,
      );
      if (prior !== undefined) {
        if (prior.ratePercent !== rate.toString()) throw new Error('Futures funding epoch rate conflict');
        return {
          state: 'SETTLED', epochId, ratePercent: prior.ratePercent, replayed: true,
          observedReference: { fillId: prior.fillId, price: prior.price }, payments: JSON.parse(prior.payments) as WalletPayment[],
        };
      }

      const observedReference = this.db.get<Reference>(
        'SELECT CAST(id AS TEXT) AS fillId, price FROM exchange_futures_fills ORDER BY id DESC LIMIT 1',
      );
      if (observedReference === undefined) return { state: 'UNAVAILABLE', reason: 'NO_COMMITTED_FILL' };
      const price = Decimal.parse(observedReference.price);
      if (!price.isPositive()) throw new Error('Invalid offline futures funding reference price');

      const deltas = this.walletDeltas(price, rate);
      const postings = this.fundedTransfers(deltas);
      const payments = deltas.map(({ accountId, amount }) => ({ accountId, amount: amount.toString() }));
      this.collateral.fund(epochId, postings);
      this.db.run(
        'INSERT INTO exchange_futures_funding_epochs VALUES (?, ?, ?, ?, ?)',
        epochId, rate.toString(), observedReference.fillId, price.toString(), JSON.stringify(payments),
      );
      return {
        state: 'SETTLED', epochId, ratePercent: rate.toString(), replayed: false,
        observedReference: { fillId: observedReference.fillId, price: price.toString() }, payments,
      };
    });
  }

  private walletDeltas(price: Decimal, rate: Decimal): WalletDelta[] {
    const amounts = new Map<string, Decimal>();
    const add = (accountId: string, amount: Decimal) =>
      amounts.set(accountId, (amounts.get(accountId) ?? Decimal.ZERO).add(amount));
    const lots = this.db.iterate<Lot>(
      `SELECT fill.buyer, fill.seller, COALESCE(reduction.remaining_quantity, fill.quantity) AS quantity
       FROM exchange_futures_fills fill
       LEFT JOIN exchange_futures_reductions reduction ON reduction.id = (
         SELECT id FROM exchange_futures_reductions WHERE fill_id = fill.id ORDER BY id DESC LIMIT 1
       )
       WHERE COALESCE(reduction.remaining_quantity, fill.quantity) <> '0'`,
    );
    for (const lot of lots) {
      const quantity = Decimal.parse(lot.quantity);
      if (!quantity.isPositive()) throw new Error('Invalid remaining futures funding quantity');
      // Round a transfer magnitude once per paired lot, so the two legs are equal and opposite.
      const amount = quantity.mul(price).percentOf(rate.abs()).roundToScale(this.quoteScale, 'floor');
      const longReceivable = rate.isNegative() ? amount : amount.neg();
      add(lot.buyer, longReceivable);
      add(lot.seller, longReceivable.neg());
    }
    return [...amounts.keys()].sort().map((accountId) => ({ accountId, amount: amounts.get(accountId)! }));
  }

  private fundedTransfers(deltas: readonly WalletDelta[]): FuturesPosting[] {
    const payers = deltas.filter(({ amount }) => amount.isNegative());
    const recipients = deltas.filter(({ amount }) => amount.isPositive());
    for (const payer of payers) {
      if (this.collateral.balance(payer.accountId, 'AVAILABLE').lt(payer.amount.abs())) {
        throw new Error('Insufficient available collateral for offline futures funding');
      }
    }
    // Settle wallet nets directly, without introducing a temporary account or drawing from position margin.
    const postings: FuturesPosting[] = [];
    let recipientIndex = 0;
    let owed = recipients[0]?.amount ?? Decimal.ZERO;
    for (const payer of payers) {
      let debit = payer.amount.abs();
      while (debit.isPositive()) {
        const recipient = recipients[recipientIndex];
        if (recipient === undefined) throw new Error('Offline futures funding payments do not net to zero');
        const paid = minDecimal(debit, owed);
        postings.push({
          from: { accountId: payer.accountId, bucket: 'AVAILABLE' },
          to: { accountId: recipient.accountId, bucket: 'AVAILABLE' },
          amount: paid,
        });
        debit = debit.sub(paid);
        owed = owed.sub(paid);
        if (owed.isZero()) {
          recipientIndex += 1;
          owed = recipients[recipientIndex]?.amount ?? Decimal.ZERO;
        }
      }
    }
    if (recipientIndex !== recipients.length) throw new Error('Offline futures funding payments do not net to zero');
    return postings;
  }
}
