import { Decimal } from '../common/decimal.ts';
import type { Database } from '../db/database.ts';
import { marginShare } from '../futures/futures-math.ts';
import { FuturesCollateral, isFuturesWallet } from './futures-collateral.ts';
import type { FuturesPosting } from './futures-collateral.ts';
import { isSpotSequence } from './spot-command-queue.ts';

type ReductionTerms = { fillId: string; quantity: string; closePrice: string };
type Offer = ReductionTerms & { offeredBy: string; cancelled: number };
type Lot = { buyer: string; seller: string; entryPrice: string; remainingQuantity: string; remainingMargin: string };
type Rules = { tickSize: string; lotSize: string; minPrice: string; maxPrice: string; quoteScale: number };
type Receipt = {
  releasedMarginPerSide: string;
  longPnl: string;
  remainingQuantity: string;
  remainingMarginPerSide: string;
};

/** Voluntary reduction of both legs of one offline lot using separately supplied wallet consent. */
export class SandboxFuturesReductions {
  private readonly db: Database;
  private readonly collateral: FuturesCollateral;
  private readonly quoteScale: number;
  private readonly tick: Decimal;
  private readonly lotSize: Decimal;
  private readonly min: Decimal;
  private readonly max: Decimal;

  constructor(db: Database) {
    const stored = db.get<{ rules: string }>('SELECT rules FROM exchange_futures_rules WHERE id = 1');
    if (stored === undefined) throw new Error('Offline futures contract is not configured');
    const rules = JSON.parse(stored.rules) as Rules;
    this.db = db;
    this.quoteScale = rules.quoteScale;
    this.tick = Decimal.parse(rules.tickSize);
    this.lotSize = Decimal.parse(rules.lotSize);
    this.min = Decimal.parse(rules.minPrice);
    this.max = Decimal.parse(rules.maxPrice);
    this.collateral = new FuturesCollateral(db, this.quoteScale);
  }

  propose(accountId: string, operationId: string, terms: ReductionTerms): 'PROPOSED' | 'CANCELLED' | 'SETTLED' {
    this.validateIdentity(accountId, operationId);
    const canonical = this.canonicalTerms(terms);
    return this.db.transaction(() => {
      const prior = this.offer(operationId);
      if (prior !== undefined) {
        this.assertTerms(prior, canonical);
        if (prior.offeredBy !== accountId) throw new Error('Futures reduction operation is owned by a different wallet');
        return prior.cancelled ? 'CANCELLED' : this.receipt(operationId) === undefined ? 'PROPOSED' : 'SETTLED';
      }
      const lot = this.ownedLot(accountId, canonical.fillId);
      if (Decimal.parse(canonical.quantity).gt(Decimal.parse(lot.remainingQuantity))) {
        throw new Error('Futures reduction exceeds remaining quantity');
      }
      this.db.run(
        'INSERT INTO exchange_futures_reduction_offers(operation_id, fill_id, offered_by, quantity, close_price) VALUES (?, ?, ?, ?, ?)',
        operationId, canonical.fillId, accountId, canonical.quantity, canonical.closePrice,
      );
      return 'PROPOSED';
    });
  }

  cancel(accountId: string, operationId: string): void {
    this.validateIdentity(accountId, operationId);
    this.db.transaction(() => {
      const offer = this.offer(operationId);
      if (offer?.offeredBy !== accountId) throw new Error('No owned futures reduction offer');
      if (this.receipt(operationId) !== undefined) throw new Error('Futures reduction is already settled');
      this.db.run('UPDATE exchange_futures_reduction_offers SET cancelled = 1 WHERE operation_id = ?', operationId);
    });
  }

  accept(accountId: string, operationId: string, terms: ReductionTerms): Receipt {
    this.validateIdentity(accountId, operationId);
    const canonical = this.canonicalTerms(terms);
    return this.db.transaction(() => {
      const offer = this.offer(operationId);
      if (offer === undefined || offer.cancelled) throw new Error('No active futures reduction offer');
      this.assertTerms(offer, canonical);
      if (offer.offeredBy === accountId) throw new Error('Futures reduction requires the opposing wallet');
      const lot = this.ownedLot(accountId, offer.fillId);
      const prior = this.receipt(operationId);
      if (prior !== undefined) return prior;

      const remaining = Decimal.parse(lot.remainingQuantity);
      const remainingMargin = Decimal.parse(lot.remainingMargin);
      const size = Decimal.parse(offer.quantity);
      if (size.gt(remaining)) throw new Error('Futures reduction exceeds remaining quantity');
      const released = marginShare(remainingMargin, size, remaining, this.quoteScale);
      const rawPnl = Decimal.parse(offer.closePrice).sub(Decimal.parse(lot.entryPrice)).mul(size);
      if (rawPnl.abs().gt(released)) throw new Error('Futures reduction loss exceeds released isolated margin');
      for (const owner of [lot.buyer, lot.seller]) {
        if (this.collateral.balance(owner, 'POSITION_LOCK').lt(remainingMargin)) {
          throw new Error('Missing isolated futures collateral');
        }
      }

      // Exactly one transfer pays PnL. Rounding toward zero keeps both legs symmetric.
      const transfer = rawPnl.abs().roundToScale(this.quoteScale, 'floor');
      const [winner, loser] = rawPnl.isNegative() ? [lot.seller, lot.buyer] : [lot.buyer, lot.seller];
      const postings: FuturesPosting[] = [];
      const pay = (from: string, to: string, amount: Decimal) => {
        if (amount.isPositive()) postings.push({
          from: { accountId: from, bucket: 'POSITION_LOCK' }, to: { accountId: to, bucket: 'AVAILABLE' }, amount,
        });
      };
      pay(loser, winner, transfer);
      pay(winner, winner, released);
      pay(loser, loser, released.sub(transfer));
      this.collateral.reduce(operationId, postings);

      const receipt: Receipt = {
        releasedMarginPerSide: released.toString(),
        longPnl: (rawPnl.isNegative() ? transfer.neg() : transfer).toString(),
        remainingQuantity: remaining.sub(size).toString(),
        remainingMarginPerSide: remainingMargin.sub(released).toString(),
      };
      this.db.run(
        `INSERT INTO exchange_futures_reductions(operation_id, fill_id, after_fill_id, released_margin, long_pnl, remaining_quantity, remaining_margin)
         VALUES (?, ?, (SELECT MAX(id) FROM exchange_futures_fills), ?, ?, ?, ?)`,
        operationId, offer.fillId, receipt.releasedMarginPerSide, receipt.longPnl,
        receipt.remainingQuantity, receipt.remainingMarginPerSide,
      );
      return receipt;
    });
  }

  private validateIdentity(accountId: string, operationId: string): void {
    if (!isFuturesWallet(accountId) || !isFuturesWallet(operationId)) throw new RangeError('Invalid futures reduction identity');
  }

  private canonicalTerms(terms: ReductionTerms): ReductionTerms {
    const price = Decimal.tryParse(terms.closePrice);
    const size = Decimal.tryParse(terms.quantity);
    if (!isSpotSequence(terms.fillId) || price === null || price.lt(this.min) || price.gt(this.max) ||
        !price.isMultipleOf(this.tick) || size === null || !size.isPositive() || !size.isMultipleOf(this.lotSize)) {
      throw new RangeError('Invalid futures reduction terms');
    }
    return { fillId: terms.fillId, quantity: size.toString(), closePrice: price.toString() };
  }

  private assertTerms(offer: Offer, terms: ReductionTerms): void {
    if (offer.fillId !== terms.fillId || offer.quantity !== terms.quantity || offer.closePrice !== terms.closePrice) {
      throw new Error('Futures reduction terms conflict');
    }
  }

  private offer(operationId: string): Offer | undefined {
    return this.db.get<Offer>(
      `SELECT CAST(fill_id AS TEXT) AS fillId, offered_by AS offeredBy, quantity, close_price AS closePrice, cancelled
       FROM exchange_futures_reduction_offers WHERE operation_id = ?`, operationId,
    );
  }

  private receipt(operationId: string): Receipt | undefined {
    const row = this.db.get<Receipt>(
      `SELECT released_margin AS releasedMarginPerSide, long_pnl AS longPnl,
       remaining_quantity AS remainingQuantity, remaining_margin AS remainingMarginPerSide
       FROM exchange_futures_reductions WHERE operation_id = ?`, operationId,
    );
    return row === undefined ? undefined : { ...row };
  }

  private ownedLot(accountId: string, fillId: string): Lot {
    const lot = this.db.get<Lot>(
      `SELECT fill.buyer, fill.seller, fill.price AS entryPrice,
       COALESCE(reduction.remaining_quantity, fill.quantity) AS remainingQuantity,
       COALESCE(reduction.remaining_margin, fill.margin_per_side) AS remainingMargin
       FROM exchange_futures_fills fill
       LEFT JOIN exchange_futures_reductions reduction ON reduction.id = (
         SELECT id FROM exchange_futures_reductions WHERE fill_id = fill.id ORDER BY id DESC LIMIT 1
       )
       WHERE fill.id = ? AND (fill.buyer = ? OR fill.seller = ?)`, fillId, accountId, accountId,
    );
    if (lot === undefined) throw new Error('No owned paired futures lot');
    return lot;
  }
}
