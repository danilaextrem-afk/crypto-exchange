import { Decimal } from '../common/decimal.ts';
import type { Database } from '../db/database.ts';
import { feeOf } from '../futures/futures-math.ts';
import { sandboxScopeOpen, type SandboxHaltSource } from '../safety/sandbox-halt.ts';
import { FuturesCollateral, isFuturesWallet } from './futures-collateral.ts';
import type { FuturesPosting } from './futures-collateral.ts';
import { isSpotSequence } from './spot-command-queue.ts';
import { planSpotMatch } from './spot-match.ts';
import type { SpotSide } from './spot-match.ts';

export type FuturesInstrument = {
  symbol: string;
  tickSize: string;
  lotSize: string;
  minPrice: string;
  maxPrice: string;
  leverage: number;
  feePercent: string;
  quoteScale: number;
};

export type FuturesCommand =
  | { kind: 'place'; side: SpotSide; limitPrice: string; quantity: string }
  | { kind: 'cancel'; orderId: string };

type FuturesResult =
  | { reason: 'INVALID_ORDER' | 'INSUFFICIENT_COLLATERAL' | 'ORDER_NOT_OPEN' }
  | { reason: 'COMPLETE' | 'RESTING' | 'SELF_TRADE_PREVENTED'; orderId: string; filled: string; resting: string; cancelled: string }
  | { reason: 'CANCELLED'; orderId: string; cancelled: string };
type CommandRow = { sequence: string; accountId: string; payload: string; result: string | null };
type OrderRow = { id: string; accountId: string; side: SpotSide; price: string; resting: string };
type Fill = {
  maker: string;
  taker: string;
  buyer: string;
  seller: string;
  quantity: string;
  price: string;
  marginPerSide: string;
  feePerSide: string;
};

function commandPayload(command: FuturesCommand): string {
  if (command?.kind === 'cancel' && typeof command.orderId === 'string' && command.orderId.length <= 19) {
    return JSON.stringify({ kind: 'cancel', orderId: command.orderId });
  }
  if (command?.kind === 'place' && (command.side === 'BUY' || command.side === 'SELL') &&
      typeof command.limitPrice === 'string' && command.limitPrice.length <= 48 &&
      typeof command.quantity === 'string' && command.quantity.length <= 48) {
    return JSON.stringify({ kind: 'place', side: command.side,
      limitPrice: Decimal.tryParse(command.limitPrice)?.toString() ?? command.limitPrice,
      quantity: Decimal.tryParse(command.quantity)?.toString() ?? command.quantity });
  }
  throw new RangeError('Invalid futures command envelope');
}

/**
 * One linear contract on explicitly seeded synthetic USDT. Opposite orders create paired
 * isolated position lots recorded in each fill. Only offline callers can run this worker.
 */
export class SandboxFuturesSettlement {
  private readonly db: Database;
  private readonly collateral: FuturesCollateral;
  private readonly tick: Decimal;
  private readonly lot: Decimal;
  private readonly min: Decimal;
  private readonly max: Decimal;
  private readonly leverage: Decimal;
  private readonly feePercent: Decimal;
  private readonly quoteScale: number;
  private readonly reservePerLot: Decimal;
  private readonly haltSource: SandboxHaltSource | undefined;

  constructor(db: Database, instrument: FuturesInstrument, options: { haltSource?: SandboxHaltSource; readOnly?: boolean } = {}) {
    const { symbol, tickSize, lotSize, minPrice, maxPrice, leverage, feePercent, quoteScale } = instrument;
    this.db = db;
    this.haltSource = options.haltSource;
    this.tick = Decimal.parse(tickSize);
    this.lot = Decimal.parse(lotSize);
    this.min = Decimal.parse(minPrice);
    this.max = Decimal.parse(maxPrice);
    this.feePercent = Decimal.parse(feePercent);
    this.quoteScale = quoteScale;
    if (!/^[A-Z0-9]{2,16}USDT-PERP$/.test(symbol) || !this.tick.isPositive() || !this.lot.isPositive() ||
        !this.min.isPositive() || !this.max.gt(this.min) ||
        !this.min.isMultipleOf(this.tick) || !this.max.isMultipleOf(this.tick) ||
        !Number.isInteger(leverage) || leverage < 1 || leverage > 20 ||
        !Number.isInteger(quoteScale) || quoteScale < 0 || quoteScale > 12 ||
        this.feePercent.isNegative() || this.feePercent.gt(Decimal.HUNDRED)) {
      throw new RangeError('Invalid offline futures contract');
    }
    this.leverage = Decimal.fromInt(leverage);
    const ceilingLotNotional = this.max.mul(this.lot);
    // At most one rounding increment for each lot, even if the entire order is split.
    this.reservePerLot = ceilingLotNotional.div(this.leverage, quoteScale, 'ceil')
      .add(feeOf(ceilingLotNotional, this.feePercent, quoteScale));
    Decimal.parse(this.reservePerLot.toString());
    const rules = JSON.stringify({ symbol, tickSize: this.tick.toString(), lotSize: this.lot.toString(),
      minPrice: this.min.toString(), maxPrice: this.max.toString(), leverage,
      feePercent: this.feePercent.toString(), quoteScale });
    this.db.transaction(() => {
      if (!options.readOnly) this.db.run('INSERT INTO exchange_futures_rules VALUES (1, ?) ON CONFLICT(id) DO NOTHING', rules);
      if (this.db.get<{ rules: string }>('SELECT rules FROM exchange_futures_rules WHERE id = 1')?.rules !== rules) {
        throw new Error('Stored offline futures contract rules differ');
      }
    }, options.readOnly ? 'deferred' : 'immediate');
    this.collateral = new FuturesCollateral(db, quoteScale);
  }

  issueSandbox(reference: string, accountId: string, amount: string): void {
    this.db.transaction(() => {
      if (!sandboxScopeOpen(this.haltSource, 'DEPOSITS')) throw new Error('Sandbox deposits are halted');
      this.collateral.issue(reference, accountId, amount);
    });
  }

  balance(accountId: string) {
    return this.db.transaction(() => ({
      available: this.collateral.balance(accountId, 'AVAILABLE').toString(),
      orderLocked: this.collateral.balance(accountId, 'ORDER_LOCK').toString(),
      positionLocked: this.collateral.balance(accountId, 'POSITION_LOCK').toString(),
    }));
  }

  fills(): Fill[] {
    return this.db.all<Fill>(
      `SELECT CAST(maker_seq AS TEXT) AS maker, CAST(taker_seq AS TEXT) AS taker,
         buyer, seller, quantity, price, margin_per_side AS marginPerSide, fee_per_side AS feePerSide
       FROM exchange_futures_fills ORDER BY id`,
    );
  }

  enqueue(accountId: string, requestId: string, command: FuturesCommand) {
    if (!isFuturesWallet(accountId) || !isFuturesWallet(requestId)) throw new RangeError('Invalid futures command identity');
    const payload = commandPayload(command);
    return this.db.transaction(() => {
      const find = () => this.db.get<CommandRow>(
        `SELECT CAST(seq AS TEXT) AS sequence, account_id AS accountId, payload, result
         FROM exchange_futures_commands WHERE account_id = ? AND request_id = ?`, accountId, requestId,
      );
      const prior = find();
      if (prior !== undefined && prior.payload !== payload) throw new Error('Futures command idempotency conflict');
      if (prior === undefined) {
        if (!sandboxScopeOpen(this.haltSource, 'TRADING')) throw new Error('Sandbox trading is halted');
        this.db.run('INSERT INTO exchange_futures_commands(account_id, request_id, payload) VALUES (?, ?, ?)', accountId, requestId, payload);
      }
      const { sequence, result } = prior ?? find()!;
      return { sequence, result: result === null ? null : JSON.parse(result) as FuturesResult, replayed: prior !== undefined };
    });
  }

  processNext(): string | null {
    return this.db.transaction(() => {
      if (!sandboxScopeOpen(this.haltSource, 'TRADING')) return null;
      const row = this.db.get<CommandRow>(
        `SELECT CAST(seq AS TEXT) AS sequence, account_id AS accountId, payload, result
         FROM exchange_futures_commands WHERE result IS NULL ORDER BY seq LIMIT 1`,
      );
      if (row === undefined) return null;
      const command = JSON.parse(row.payload) as FuturesCommand;
      const result = command.kind === 'place' ? this.place(row.sequence, row.accountId, command)
        : this.cancel(row.sequence, row.accountId, command.orderId);
      this.db.run('UPDATE exchange_futures_commands SET result = ? WHERE seq = ?', JSON.stringify(result), row.sequence);
      return row.sequence;
    });
  }

  reconcile(): string[] {
    return this.db.transaction(() => {
      const errors = this.collateral.reconcile();
      const orderMargin = new Map<string, Decimal>();
      const positionMargin = new Map<string, Decimal>();
      let totalFees = Decimal.ZERO;
      const add = (bucket: Map<string, Decimal>, accountId: string, amount: Decimal) =>
        bucket.set(accountId, (bucket.get(accountId) ?? Decimal.ZERO).add(amount));
      for (const order of this.openOrders()) add(orderMargin, order.accountId, this.reserve(Decimal.parse(order.resting)));
      const positions = this.db.iterate<Fill & { remainingMargin: string }>(
        `SELECT CAST(fill.maker_seq AS TEXT) AS maker, CAST(fill.taker_seq AS TEXT) AS taker,
          fill.buyer, fill.seller, fill.quantity, fill.price,
          fill.margin_per_side AS marginPerSide, fill.fee_per_side AS feePerSide,
          COALESCE(reduction.remaining_margin, fill.margin_per_side) AS remainingMargin
         FROM exchange_futures_fills fill
         LEFT JOIN exchange_futures_reductions reduction ON reduction.id = (
           SELECT id FROM exchange_futures_reductions WHERE fill_id = fill.id ORDER BY id DESC LIMIT 1
         )`,
      );
      for (const fill of positions) {
        const margin = Decimal.parse(fill.marginPerSide);
        const price = Decimal.parse(fill.price);
        const quantity = Decimal.parse(fill.quantity);
        const calculated = this.fillTerms(price, quantity);
        if (!calculated.margin.eq(margin) || !calculated.fee.eq(Decimal.parse(fill.feePerSide))) {
          errors.push(`Futures fill margin or fee mismatch for ${fill.maker}/${fill.taker}`);
        }
        totalFees = totalFees.add(calculated.fee).add(calculated.fee);
        const remaining = Decimal.parse(fill.remainingMargin);
        if (remaining.isNegative() || remaining.gt(margin)) errors.push(`Invalid futures remaining margin for ${fill.maker}/${fill.taker}`);
        if (!remaining.isZero()) {
          add(positionMargin, fill.buyer, remaining);
          add(positionMargin, fill.seller, remaining);
        }
      }
      if (!this.collateral.fees().eq(totalFees)) errors.push('Futures fees differ from committed fills');
      for (const row of this.db.iterate<{ accountId: string; bucket: 'ORDER_LOCK' | 'POSITION_LOCK'; amount: string }>(
        `SELECT account_id AS accountId, bucket, amount FROM exchange_futures_balances WHERE bucket IN ('ORDER_LOCK', 'POSITION_LOCK')`,
      )) {
        const expected = row.bucket === 'ORDER_LOCK' ? orderMargin : positionMargin;
        if (!(expected.get(row.accountId) ?? Decimal.ZERO).eq(Decimal.parse(row.amount))) {
          errors.push(`Futures ${row.bucket} mismatch for ${row.accountId}`);
        }
        expected.delete(row.accountId);
      }
      for (const accountId of orderMargin.keys()) errors.push(`Missing futures order reserve for ${accountId}`);
      for (const accountId of positionMargin.keys()) errors.push(`Missing futures position margin for ${accountId}`);
      return errors;
    });
  }

  private openOrders(): OrderRow[] {
    return this.db.all<OrderRow>(
      `SELECT CAST(seq AS TEXT) AS id, account_id AS accountId, side, price, resting
       FROM exchange_futures_orders WHERE resting <> '0'`,
    );
  }

  private reserve(quantity: Decimal): Decimal {
    if (quantity.isNegative() || !quantity.isMultipleOf(this.lot)) throw new Error('Invalid stored futures quantity');
    return this.reservePerLot.mul(quantity.div(this.lot, 0, 'floor'));
  }

  private fillTerms(price: Decimal, quantity: Decimal) {
    if (price.lt(this.min) || price.gt(this.max) || !price.isMultipleOf(this.tick)) {
      throw new Error('Futures fill violates the stored price band');
    }
    if (!quantity.isPositive() || !quantity.isMultipleOf(this.lot)) throw new Error('Futures fill violates the stored lot size');
    const notional = quantity.mul(price);
    return { margin: notional.div(this.leverage, this.quoteScale, 'ceil'), fee: feeOf(notional, this.feePercent, this.quoteScale) };
  }

  private place(id: string, accountId: string, command: Extract<FuturesCommand, { kind: 'place' }>): FuturesResult {
    const price = Decimal.tryParse(command.limitPrice);
    const quantity = Decimal.tryParse(command.quantity);
    if (price === null || price.lt(this.min) || price.gt(this.max) || !price.isMultipleOf(this.tick) ||
        quantity === null || !quantity.isPositive() || !quantity.isMultipleOf(this.lot)) return { reason: 'INVALID_ORDER' };
    const reserved = this.reserve(quantity);
    if (Decimal.tryParse(reserved.toString()) === null) return { reason: 'INVALID_ORDER' };
    if (this.collateral.balance(accountId, 'AVAILABLE').lt(reserved)) return { reason: 'INSUFFICIENT_COLLATERAL' };

    const book = this.openOrders();
    const makers = new Map(book.map((order) => [order.id, order]));
    const { reason, fills, filled, resting, cancelled } = planSpotMatch({
      id, accountId, side: command.side, limitPrice: price.toString(), quantity: quantity.toString(), tif: 'GTC',
    }, book.map((order) => ({ ...order, remaining: order.resting, sequence: BigInt(order.id) })));
    if (reason === 'FOK_UNFILLED' || reason === 'IOC_REMAINDER' || reason === 'POST_ONLY_WOULD_TRADE') {
      throw new Error('Unexpected outcome for a futures GTC order');
    }
    this.db.run(
      'INSERT INTO exchange_futures_orders VALUES (?, ?, ?, ?, ?, ?, ?)',
      id, accountId, command.side, price.toString(), quantity.toString(), resting, cancelled,
    );
    const postings: FuturesPosting[] = [];
    const ownerMove = (owner: string, from: 'AVAILABLE' | 'ORDER_LOCK', to: 'AVAILABLE' | 'ORDER_LOCK' | 'POSITION_LOCK', amount: Decimal) => {
      if (amount.isPositive()) postings.push({ from: { accountId: owner, bucket: from }, to: { accountId: owner, bucket: to }, amount });
    };
    ownerMove(accountId, 'AVAILABLE', 'ORDER_LOCK', this.reserve(quantity.sub(Decimal.parse(cancelled))));
    for (const fill of fills) {
      const maker = makers.get(fill.makerId)!;
      const size = Decimal.parse(fill.quantity);
      const { margin, fee } = this.fillTerms(Decimal.parse(fill.price), size);
      const unused = this.reserve(size).sub(margin).sub(fee);
      if (unused.isNegative()) throw new Error('Futures fill exceeds its reserve');
      for (const owner of [maker.accountId, accountId]) {
        ownerMove(owner, 'ORDER_LOCK', 'POSITION_LOCK', margin);
        if (fee.isPositive()) postings.push({
          from: { accountId: owner, bucket: 'ORDER_LOCK' }, to: { accountId: '@fees', bucket: 'FEES' }, amount: fee,
        });
        ownerMove(owner, 'ORDER_LOCK', 'AVAILABLE', unused);
      }
      this.db.run('UPDATE exchange_futures_orders SET resting = ? WHERE seq = ?', fill.makerRemaining, maker.id);
      const [buyer, seller] = command.side === 'BUY' ? [accountId, maker.accountId] : [maker.accountId, accountId];
      this.db.run(
        `INSERT INTO exchange_futures_fills(maker_seq, taker_seq, buyer, seller, quantity, price, margin_per_side, fee_per_side)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        maker.id, id, buyer, seller, fill.quantity, fill.price, margin.toString(), fee.toString(),
      );
    }
    this.collateral.settle(id, postings);
    return { reason, orderId: id, filled, resting, cancelled };
  }

  private cancel(sequence: string, accountId: string, orderId: string): FuturesResult {
    if (!isSpotSequence(orderId)) return { reason: 'ORDER_NOT_OPEN' };
    const order = this.db.get<{ resting: string }>(
      "SELECT resting FROM exchange_futures_orders WHERE seq = ? AND account_id = ? AND resting <> '0'", orderId, accountId,
    );
    if (order === undefined) return { reason: 'ORDER_NOT_OPEN' };
    this.collateral.settle(sequence, [{
      from: { accountId, bucket: 'ORDER_LOCK' },
      to: { accountId, bucket: 'AVAILABLE' },
      amount: this.reserve(Decimal.parse(order.resting)),
    }]);
    this.db.run("UPDATE exchange_futures_orders SET cancelled = resting, resting = '0' WHERE seq = ?", orderId);
    return { reason: 'CANCELLED', orderId, cancelled: order.resting };
  }
}
