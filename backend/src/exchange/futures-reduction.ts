import { Decimal } from '../common/decimal.ts';
import type { Database } from '../db/database.ts';
import { isStopLossHit, isTakeProfitHit, marginShare } from '../futures/futures-math.ts';
import { sandboxScopeOpen, type SandboxHaltSource } from '../safety/sandbox-halt.ts';
import { FuturesCollateral, isFuturesWallet } from './futures-collateral.ts';
import type { FuturesPosting } from './futures-collateral.ts';
import { assessOfflineFuturesLot } from './futures-liquidation-review.ts';
import { readOfflineFuturesReferenceMark, type OfflineFuturesReferenceMark } from './futures-reference-mark.ts';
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
type ProtectionTerms = { fillId: string; stopLoss: string | null; takeProfit: string | null };
type Protection = ProtectionTerms & { offeredBy: string; acceptedBy: string | null; cancelled: number };
type Trigger = 'LIQUIDATION' | 'STOP_LOSS' | 'TAKE_PROFIT';
type Mark = Extract<OfflineFuturesReferenceMark, { state: 'AVAILABLE' }>;
type RiskResult =
  | Extract<OfflineFuturesReferenceMark, { state: 'UNAVAILABLE' }>
  | { state: 'DEFERRED'; reason: 'LOT_CLOSED' | 'NO_TRIGGER' | 'NOT_AUTHORIZED' | 'DEFICIT' | 'OFF_TICK' | 'HALTED' }
  | { state: 'SETTLED'; trigger: Trigger; closePrice: string; receipt: Receipt; replayed: boolean; insurancePaid?: string };

/** Reduces the two legs of a synthetic isolated lot together. */
export class SandboxFuturesReductions {
  private readonly db: Database;
  private readonly collateral: FuturesCollateral;
  private readonly quoteScale: number;
  private readonly tick: Decimal;
  private readonly lotSize: Decimal;
  private readonly min: Decimal;
  private readonly max: Decimal;
  private readonly haltSource: SandboxHaltSource | undefined;
  private readonly insuranceLimit: Decimal;

  constructor(db: Database, haltSource?: SandboxHaltSource, insuranceLimit = '0') {
    const stored = db.get<{ rules: string }>('SELECT rules FROM exchange_futures_rules WHERE id = 1');
    if (stored === undefined) throw new Error('Offline futures contract is not configured');
    const rules = JSON.parse(stored.rules) as Rules;
    this.db = db;
    this.haltSource = haltSource;
    this.quoteScale = rules.quoteScale;
    this.tick = Decimal.parse(rules.tickSize);
    this.lotSize = Decimal.parse(rules.lotSize);
    this.min = Decimal.parse(rules.minPrice);
    this.max = Decimal.parse(rules.maxPrice);
    this.collateral = new FuturesCollateral(db, this.quoteScale);
    this.insuranceLimit = Decimal.parse(insuranceLimit);
    if (this.insuranceLimit.isNegative() || this.insuranceLimit.scale > this.quoteScale ||
        (this.insuranceLimit.isPositive() && typeof haltSource !== 'function')) {
      throw new RangeError('Invalid synthetic insurance limit or halt source');
    }
  }

  /** Transfer already-issued synthetic collateral from the consenting fixture wallet. */
  contributeInsurance(accountId: string, reference: string, amount: string): void {
    this.db.transaction(() => {
      if (this.haltSource === undefined || !sandboxScopeOpen(this.haltSource, 'TRADING')) throw new Error('Sandbox trading is halted');
      this.collateral.contributeInsurance(reference, accountId, Decimal.parse(amount));
    });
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
      if (!sandboxScopeOpen(this.haltSource, 'TRADING')) throw new Error('Sandbox trading is halted');
      return this.settle(operationId, canonical, lot);
    });
  }

  proposeProtection(accountId: string, operationId: string, terms: ProtectionTerms, now: number): void {
    this.validateIdentity(accountId, operationId);
    const canonical = this.canonicalProtection(terms);
    this.db.transaction(() => {
      const prior = this.protection(operationId);
      if (prior !== undefined) {
        this.assertProtection(prior, canonical);
        if (prior.offeredBy !== accountId) throw new Error('Futures protection is owned by a different wallet');
        return;
      }
      const lot = this.ownedLot(accountId, canonical.fillId);
      this.assertInactiveProtection(lot, accountId, canonical, now);
      this.db.run(
        'INSERT INTO exchange_futures_protection(id, fill_id, offered_by, stop_loss, take_profit) VALUES (?, ?, ?, ?, ?)',
        operationId, canonical.fillId, accountId, canonical.stopLoss, canonical.takeProfit,
      );
    });
  }

  acceptProtection(accountId: string, operationId: string, terms: ProtectionTerms, now: number): void {
    this.validateIdentity(accountId, operationId);
    const canonical = this.canonicalProtection(terms);
    this.db.transaction(() => {
      const protection = this.protection(operationId);
      if (protection === undefined || protection.cancelled) throw new Error('No active futures protection proposal');
      this.assertProtection(protection, canonical);
      if (protection.offeredBy === accountId) throw new Error('Futures protection requires the opposing wallet');
      const lot = this.ownedLot(accountId, protection.fillId);
      if (protection.acceptedBy === accountId) return;
      this.assertInactiveProtection(lot, protection.offeredBy, canonical, now);
      this.db.run('UPDATE exchange_futures_protection SET accepted_by = ? WHERE id = ?', accountId, operationId);
    });
  }

  cancelProtection(accountId: string, operationId: string): void {
    this.validateIdentity(accountId, operationId);
    this.db.transaction(() => {
      const protection = this.protection(operationId);
      if (protection === undefined) throw new Error('No futures protection proposal');
      this.ownedLot(accountId, protection.fillId);
      this.db.run('UPDATE exchange_futures_protection SET cancelled = 1 WHERE id = ?', operationId);
    });
  }

  /** Explicit offline evaluation. Maintenance takes precedence over either protection trigger. */
  executeProtection(operationId: string, now: number): RiskResult {
    if (!isFuturesWallet(operationId)) throw new RangeError('Invalid futures protection identity');
    return this.db.transaction(() => {
      const protection = this.protection(operationId);
      if (protection === undefined) return { state: 'DEFERRED', reason: 'NOT_AUTHORIZED' };
      const lot = this.ownedLot(protection.offeredBy, protection.fillId);
      const counterparty = lot.buyer === protection.offeredBy ? lot.seller : lot.buyer;
      const key = '@risk:protection:' + operationId;
      const prior = this.riskReceipt(key);
      if (prior !== undefined) return prior;
      if (protection.cancelled || protection.acceptedBy !== counterparty) return { state: 'DEFERRED', reason: 'NOT_AUTHORIZED' };
      return this.riskReceipt('@risk:liquidation:' + protection.fillId) ??
        this.evaluateRiskExit(lot, protection.fillId, operationId, protection, now);
    });
  }

  liquidate(accountId: string, fillId: string, now: number): RiskResult {
    if (!isFuturesWallet(accountId) || !isSpotSequence(fillId)) throw new RangeError('Invalid futures liquidation identity');
    return this.db.transaction(() => {
      const lot = this.ownedLot(accountId, fillId);
      return this.riskReceipt('@risk:liquidation:' + fillId) ?? this.evaluateRiskExit(lot, fillId, null, null, now);
    });
  }

  private evaluateRiskExit(lot: Lot, fillId: string, protectionId: string | null, protection: Protection | null, now: number): RiskResult {
    if (!sandboxScopeOpen(this.haltSource, 'TRADING')) return { state: 'DEFERRED', reason: 'HALTED' };
    const quantity = Decimal.parse(lot.remainingQuantity);
    if (quantity.isZero()) return { state: 'DEFERRED', reason: 'LOT_CLOSED' };
    const mark = readOfflineFuturesReferenceMark(this.db, now);
    if (mark.state === 'UNAVAILABLE') return mark;
    const price = Decimal.parse(mark.price);
    const entry = Decimal.parse(lot.entryPrice);
    const margin = Decimal.parse(lot.remainingMargin);
    const long = assessOfflineFuturesLot('LONG', entry, price, quantity, margin, this.quoteScale);
    const short = assessOfflineFuturesLot('SHORT', entry, price, quantity, margin, this.quoteScale);
    let trigger: Trigger;
    if (long.belowMaintenance || short.belowMaintenance) {
      trigger = 'LIQUIDATION';
      protectionId = null;
    } else {
      if (protection === null) return { state: 'DEFERRED', reason: 'NO_TRIGGER' };
      const side = protection.offeredBy === lot.buyer ? 'LONG' : 'SHORT';
      if (protection.stopLoss !== null && isStopLossHit(side, price, Decimal.parse(protection.stopLoss))) trigger = 'STOP_LOSS';
      else if (protection.takeProfit !== null && isTakeProfitHit(side, price, Decimal.parse(protection.takeProfit))) trigger = 'TAKE_PROFIT';
      else return { state: 'DEFERRED', reason: 'NO_TRIGGER' };
    }
    const rawLoss = price.sub(entry).abs().mul(quantity);
    let insurance = Decimal.ZERO;
    if (rawLoss.gt(margin)) {
      const shortfall = rawLoss.sub(margin);
      if (shortfall.gt(this.insuranceLimit) || shortfall.gt(this.collateral.insuranceBalance())) {
        return { state: 'DEFERRED', reason: 'DEFICIT' };
      }
      insurance = shortfall.roundToScale(this.quoteScale, 'floor');
    }
    if (!price.isMultipleOf(this.tick)) return { state: 'DEFERRED', reason: 'OFF_TICK' };
    const key = protectionId === null ? '@risk:liquidation:' + fillId : '@risk:protection:' + protectionId;
    return this.recordRiskExit(key, { fillId, quantity: quantity.toString(), closePrice: mark.price }, lot, mark, trigger, protectionId, insurance);
  }

  private recordRiskExit(key: string, terms: ReductionTerms, lot: Lot, mark: Mark, trigger: Trigger, protectionId: string | null, insurance: Decimal): RiskResult {
    this.db.run(
      'INSERT INTO exchange_futures_reduction_offers(operation_id, fill_id, offered_by, quantity, close_price) VALUES (?, ?, ?, ?, ?)',
      key, terms.fillId, '@risk', terms.quantity, terms.closePrice,
    );
    const receipt = this.settle(key, terms, lot, insurance);
    this.db.run('INSERT INTO exchange_futures_risk_exits VALUES (?, ?, ?, ?, ?, ?)',
      key, protectionId, trigger, mark.asOf, JSON.stringify(mark.tradeSequences), insurance.toString());
    return { state: 'SETTLED', trigger, closePrice: mark.price, receipt, replayed: false,
      ...(insurance.isPositive() ? { insurancePaid: insurance.toString() } : {}) };
  }

  private riskReceipt(key: string): RiskResult | undefined {
    const exit = this.db.get<{ trigger: Trigger; closePrice: string; insurancePaid: string }>(
      `SELECT e.trigger, o.close_price AS closePrice, e.insurance_paid AS insurancePaid FROM exchange_futures_risk_exits e
       JOIN exchange_futures_reduction_offers o USING (operation_id) WHERE e.operation_id = ?`, key,
    );
    if (exit === undefined) return undefined;
    const receipt = this.receipt(key);
    if (receipt === undefined) throw new Error('Missing futures risk exit receipt');
    const { insurancePaid, ...details } = exit;
    return { state: 'SETTLED', ...details, receipt, replayed: true,
      ...(insurancePaid !== '0' ? { insurancePaid } : {}) };
  }

  private settle(operationId: string, terms: ReductionTerms, lot: Lot, insurance?: Decimal): Receipt {
    const remaining = Decimal.parse(lot.remainingQuantity);
    const remainingMargin = Decimal.parse(lot.remainingMargin);
    const size = Decimal.parse(terms.quantity);
    if (size.gt(remaining)) throw new Error('Futures reduction exceeds remaining quantity');
    const released = marginShare(remainingMargin, size, remaining, this.quoteScale);
    const rawPnl = Decimal.parse(terms.closePrice).sub(Decimal.parse(lot.entryPrice)).mul(size);
    if (insurance === undefined && rawPnl.abs().gt(released)) throw new Error('Futures reduction loss exceeds released isolated margin');
    for (const owner of [lot.buyer, lot.seller]) {
      if (this.collateral.balance(owner, 'POSITION_LOCK').lt(remainingMargin)) {
        throw new Error('Missing isolated futures collateral');
      }
    }
    // Exactly one transfer pays PnL. Rounding toward zero keeps both legs symmetric.
    const transfer = rawPnl.abs().roundToScale(this.quoteScale, 'floor');
    const fromMargin = transfer.sub(insurance ?? Decimal.ZERO);
    if (fromMargin.isNegative() || fromMargin.gt(released)) {
      throw new Error('Futures reduction exceeds released isolated margin after insurance');
    }
    const [winner, loser] = rawPnl.isNegative() ? [lot.seller, lot.buyer] : [lot.buyer, lot.seller];
    const postings: FuturesPosting[] = [];
    const pay = (from: string, to: string, amount: Decimal) => {
      if (amount.isPositive()) postings.push({
        from: { accountId: from, bucket: 'POSITION_LOCK' }, to: { accountId: to, bucket: 'AVAILABLE' }, amount,
      });
    };
    pay(loser, winner, fromMargin);
    pay(winner, winner, released);
    pay(loser, loser, released.sub(fromMargin));
    this.collateral.reduce(operationId, postings, insurance?.isPositive() ? { wallet: winner, amount: insurance } : undefined);

    const receipt: Receipt = {
      releasedMarginPerSide: released.toString(),
      longPnl: (rawPnl.isNegative() ? transfer.neg() : transfer).toString(),
      remainingQuantity: remaining.sub(size).toString(),
      remainingMarginPerSide: remainingMargin.sub(released).toString(),
    };
    this.db.run(
      `INSERT INTO exchange_futures_reductions(operation_id, fill_id, after_fill_id, released_margin, long_pnl, remaining_quantity, remaining_margin)
       VALUES (?, ?, (SELECT MAX(id) FROM exchange_futures_fills), ?, ?, ?, ?)`,
      operationId, terms.fillId, receipt.releasedMarginPerSide, receipt.longPnl,
      receipt.remainingQuantity, receipt.remainingMarginPerSide,
    );
    return receipt;
  }

  private protection(operationId: string): Protection | undefined {
    return this.db.get<Protection>(
      `SELECT CAST(fill_id AS TEXT) AS fillId, offered_by AS offeredBy, accepted_by AS acceptedBy,
       stop_loss AS stopLoss, take_profit AS takeProfit, cancelled
       FROM exchange_futures_protection WHERE id = ?`, operationId,
    );
  }

  private canonicalProtection(terms: ProtectionTerms): ProtectionTerms {
    const price = (value: string | null) => value === null ? null : this.canonicalTerms({
      fillId: terms.fillId, closePrice: value, quantity: this.lotSize.toString(),
    }).closePrice;
    if (terms.stopLoss === null && terms.takeProfit === null) throw new RangeError('Futures protection needs a trigger');
    return { fillId: terms.fillId, stopLoss: price(terms.stopLoss), takeProfit: price(terms.takeProfit) };
  }

  private assertProtection(prior: Protection, terms: ProtectionTerms): void {
    if (prior.fillId !== terms.fillId || prior.stopLoss !== terms.stopLoss || prior.takeProfit !== terms.takeProfit) {
      throw new Error('Futures protection terms conflict');
    }
  }

  private assertInactiveProtection(lot: Lot, proposer: string, terms: ProtectionTerms, now: number): void {
    const mark = readOfflineFuturesReferenceMark(this.db, now);
    if (mark.state !== 'AVAILABLE') throw new Error('Fresh futures reference required to consent to protection');
    const side = lot.buyer === proposer ? 'LONG' : 'SHORT';
    const price = Decimal.parse(mark.price);
    const quantity = Decimal.parse(lot.remainingQuantity);
    const entry = Decimal.parse(lot.entryPrice);
    const margin = Decimal.parse(lot.remainingMargin);
    const aboveMaintenance = (at: Decimal) =>
      !assessOfflineFuturesLot('LONG', entry, at, quantity, margin, this.quoteScale).belowMaintenance &&
      !assessOfflineFuturesLot('SHORT', entry, at, quantity, margin, this.quoteScale).belowMaintenance;
    if (!aboveMaintenance(price)) {
      throw new RangeError('Futures protection requires a position above maintenance');
    }
    if (terms.stopLoss !== null) {
      const stopLoss = Decimal.parse(terms.stopLoss);
      if (isStopLossHit(side, price, stopLoss) || !aboveMaintenance(stopLoss)) {
        throw new RangeError('Futures stop loss is outside the safe side of the current mark and maintenance threshold');
      }
    }
    if (terms.takeProfit !== null) {
      const takeProfit = Decimal.parse(terms.takeProfit);
      if (isTakeProfitHit(side, price, takeProfit) || !aboveMaintenance(takeProfit)) {
        throw new RangeError('Futures take profit is outside the safe side of the current mark and maintenance threshold');
      }
    }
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
