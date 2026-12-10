import { Decimal, minDecimal } from '../common/decimal.ts';
import type { Database } from '../db/database.ts';
import { sandboxScopeOpen, type SandboxHaltSource } from '../safety/sandbox-halt.ts';
import { FuturesCollateral, isFuturesWallet } from './futures-collateral.ts';
import type { FuturesPosting } from './futures-collateral.ts';
import { iterateOfflineOpenFuturesLots } from './futures-open-lots.ts';
import { readOfflineFuturesReferenceMark, type OfflineFuturesReferenceMark } from './futures-reference-mark.ts';

type WalletPayment = { accountId: string; amount: string };
type Reference = { fillId: string; price: string };
type FundingRow = Reference & { ratePercent: string; payments: string };
type WalletDelta = { accountId: string; amount: Decimal };

export type OfflineFundingResult =
  | { state: 'UNAVAILABLE'; reason: 'NO_COMMITTED_FILL' | 'NO_FRESH_SPOT_MARK' | 'HALTED' }
  | {
    state: 'SETTLED';
    epochId: string;
    ratePercent: string;
    observedReference: Reference;
    payments: WalletPayment[];
    replayed: boolean;
  };

export function parseOfflineFundingRate(ratePercent: string): Decimal {
  const rate = Decimal.tryParse(ratePercent);
  if (rate === null || rate.abs().gt(Decimal.ONE)) throw new RangeError('Invalid offline futures funding epoch or rate');
  return rate;
}

export class OfflineFundingInsufficientCollateral extends Error {}

const SCHEDULED_EPOCH_PREFIX = '@schedule:';

/** Explicitly invoked offline epoch runner. Rates are never inferred and epochs are unscheduled. */
export class SandboxFuturesFunding {
  private readonly db: Database;
  private readonly collateral: FuturesCollateral;
  private readonly quoteScale: number;
  private readonly haltSource: SandboxHaltSource | undefined;

  constructor(db: Database, haltSource?: SandboxHaltSource) {
    const stored = db.get<{ quoteScale: number }>(
      "SELECT json_extract(rules, '$.quoteScale') AS quoteScale FROM exchange_futures_rules WHERE id = 1",
    );
    if (stored === undefined || !Number.isInteger(stored.quoteScale) || stored.quoteScale < 0 || stored.quoteScale > 12) {
      throw new Error('Offline futures contract is not configured');
    }
    this.db = db;
    this.haltSource = haltSource;
    this.quoteScale = stored.quoteScale;
    this.collateral = new FuturesCollateral(db, this.quoteScale);
  }

  settle(epochId: string, ratePercent: string): OfflineFundingResult {
    if (!isFuturesWallet(epochId)) throw new RangeError('Invalid offline futures funding epoch or rate');
    return this.settleEpoch(epochId, parseOfflineFundingRate(ratePercent));
  }

  settleScheduledSlot(): OfflineFundingResult {
    return this.db.transaction(() => {
      const state = this.db.get<{ interval: number; rate: string; observedAt: number | null }>(
        'SELECT funding_interval_ms AS interval, funding_rate AS rate, observed_at AS observedAt FROM exchange_futures_schedule WHERE slot = 1',
      );
      if (state === undefined || state.observedAt === null) throw new Error('Synthetic funding has no observed slot');
      if (!sandboxScopeOpen(this.haltSource, 'TRADING')) return { state: 'UNAVAILABLE', reason: 'HALTED' };
      const mark = readOfflineFuturesReferenceMark(this.db, state.observedAt);
      if (mark.state === 'UNAVAILABLE') {
        return { state: 'UNAVAILABLE', reason: 'NO_FRESH_SPOT_MARK' };
      }
      const slot = state.observedAt - state.observedAt % state.interval;
      return this.settleEpoch(SCHEDULED_EPOCH_PREFIX + slot, parseOfflineFundingRate(state.rate), mark);
    });
  }

  private settleEpoch(epochId: string, rate: Decimal, mark?: Extract<OfflineFuturesReferenceMark, { state: 'AVAILABLE' }>): OfflineFundingResult {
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

      if (!sandboxScopeOpen(this.haltSource, 'TRADING')) return { state: 'UNAVAILABLE', reason: 'HALTED' };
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
        `INSERT INTO exchange_futures_funding_epochs
         (epoch_id, rate_percent, reference_fill_id, reference_price, net_payments, scheduled_observed_at, scheduled_trade_sequences)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        epochId, rate.toString(), observedReference.fillId, price.toString(), JSON.stringify(payments),
        mark?.asOf ?? null, mark === undefined ? null : JSON.stringify(mark.tradeSequences),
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
    for (const lot of iterateOfflineOpenFuturesLots(this.db)) {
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
        throw new OfflineFundingInsufficientCollateral('Insufficient available collateral for offline futures funding');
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
