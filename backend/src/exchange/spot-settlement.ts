import { Decimal } from '../common/decimal.ts';
import type { Database } from '../db/database.ts';
import { isSpotSequence, SpotCommandQueue } from './spot-command-queue.ts';
import type { SpotCommand } from './spot-command-queue.ts';
import { SpotLedger } from './spot-ledger.ts';
import type { SpotBalance } from './spot-ledger.ts';
import { planSpotMatch } from './spot-match.ts';
import type { SpotSide } from './spot-match.ts';
import { spotFee, SPOT_FEE_ACCOUNT, SPOT_FEE_SCHEDULE } from './spot-fees.ts';

/** Sandbox abuse guard, account-wide across instruments. Existing orders are never cancelled by this rule. */
export const SPOT_MAX_OPEN_ORDERS_PER_ACCOUNT = 200;

export interface SpotInstrument {
  symbol: string;
  base: string;
  quote: string;
  tickSize: string;
  quantityStep: string;
  minNotional: string;
}

// Limit the speculative grouping cost on highly diverse books. At the limit
// the entire book is reloaded, never traded from a truncated result.
const GROUP_PROBE_LIMIT = 32;

type OrderRow = { id: string; accountId: string; side: SpotSide; price: string; filled: string; resting: string };
type Transfer = { asset: string; from: SpotBalance; to: SpotBalance; amount: string };
type PlaceCommand = Extract<SpotCommand, { kind: 'place' }>;

function balance(accountId: string, bucket: SpotBalance['bucket']): SpotBalance {
  return { accountId, bucket };
}

/** Explicitly invoked sandbox worker for one persistently configured instrument. */
export class SpotSettlement {
  private readonly db: Database;
  private readonly instrument: Readonly<SpotInstrument>;
  private readonly tick: Decimal;
  private readonly quantityStep: Decimal;
  private readonly minNotional: Decimal;
  private readonly queue: SpotCommandQueue;
  private readonly ledger: SpotLedger;
  private readonly now: () => number;

  constructor(db: Database, instrument: SpotInstrument, now: () => number = Date.now) {
    const { symbol, base, quote, tickSize, quantityStep, minNotional } = instrument;
    this.db = db;
    this.now = now;
    this.tick = Decimal.parse(tickSize);
    this.quantityStep = Decimal.parse(quantityStep);
    this.minNotional = Decimal.parse(minNotional);
    if (!/^[A-Z0-9]{1,16}$/.test(base) || !/^[A-Z0-9]{1,16}$/.test(quote) ||
        symbol !== base + quote || symbol.length > 24 || base === quote || !this.tick.isPositive() || !this.quantityStep.isPositive() ||
        !this.minNotional.isPositive() || this.tick.scale + this.quantityStep.scale > 24) {
      throw new RangeError('Invalid spot instrument');
    }
    this.instrument = { symbol, base, quote, tickSize: this.tick.toString(),
      quantityStep: this.quantityStep.toString(), minNotional: this.minNotional.toString() };
    const rules = JSON.stringify(this.instrument);
    db.transaction(() => {
      db.run('INSERT INTO exchange_spot_instruments VALUES (?, ?) ON CONFLICT(symbol) DO NOTHING', symbol, rules);
      if (db.get<{ rules: string }>('SELECT rules FROM exchange_spot_instruments WHERE symbol = ?', symbol)?.rules !== rules) {
        throw new Error('Stored spot instrument rules differ');
      }
    });
    this.queue = new SpotCommandQueue(db);
    this.ledger = new SpotLedger(db);
  }

  processNext(): string | null {
    return this.queue.processNext(this.instrument.symbol, (command, accountId, id) => {
      if (typeof accountId !== 'string' || !accountId.length || accountId.length > 128 ||
          accountId.startsWith('@') || accountId.trim() !== accountId || command.symbol !== this.instrument.symbol) {
        return rejected('INVALID_ORDER');
      }
      switch (command.kind) {
        case 'place': return this.place(command, accountId, id);
        case 'cancel': return this.cancel(command.orderId, accountId, id);
        default: return rejected('INVALID_ORDER');
      }
    });
  }

  market() {
    const { symbol, base, quote, tickSize, quantityStep, minNotional } = this.instrument;
    return { symbol, base, quote, tickSize, qtyStep: quantityStep, minQty: quantityStep, minNotional, ...SPOT_FEE_SCHEDULE, state: 'AVAILABLE' as const };
  }

  /** Read a consistent book and outbox cursor for recovery or resubscription. */
  snapshot() {
    const { symbol } = this.instrument;
    return this.db.transaction(() => {
      // Group identical text values in SQLite to avoid materializing every
      // individual order in JavaScript. Never use SQLite SUM/REAL for money.
      const groups = this.db.all<{ side: SpotSide; price: string; resting: string; count: string }>(
        `SELECT side, price, resting, CAST(COUNT(*) AS TEXT) AS count
           FROM exchange_spot_orders WHERE symbol = ? AND resting <> '0'
          GROUP BY side, price, resting`, symbol,
      );
      const levels = { BUY: new Map<string, Decimal>(), SELL: new Map<string, Decimal>() };
      for (const { side, price, resting, count } of groups) {
        const byPrice = levels[side];
        const quantity = Decimal.parse(resting).mul(Decimal.fromInt(BigInt(count)));
        byPrice.set(price, (byPrice.get(price) ?? Decimal.ZERO).add(quantity));
      }
      const sorted = (side: SpotSide) => [...levels[side]]
        .map(([price, quantity]) => ({ price, quantity: quantity.toString(), sortPrice: Decimal.parse(price) }))
        .sort((a, b) => side === 'BUY' ? b.sortPrice.cmp(a.sortPrice) : a.sortPrice.cmp(b.sortPrice))
        .map(({ price, quantity }) => ({ price, quantity }));
      const cursor = this.db.get<{ sequence: string }>(
        'SELECT CAST(COALESCE(MAX(seq), 0) AS TEXT) AS sequence FROM exchange_spot_outbox WHERE symbol = ?', symbol,
      )!;
      return { symbol, sequence: cursor.sequence, bids: sorted('BUY'), asks: sorted('SELL'), serverTime: this.timestamp() };
    });
  }

  private openOrders(): OrderRow[] {
    return this.db.all<OrderRow>(
      "SELECT CAST(seq AS TEXT) AS id, account_id AS accountId, side, price, filled, resting FROM exchange_spot_orders WHERE symbol = ? AND resting <> '0'",
      this.instrument.symbol,
    );
  }

  private matchingOrders(side: SpotSide, quantity: Decimal, incomingId: string): OrderRow[] {
    const symbol = this.instrument.symbol;
    // seq is an integer primary key. Reject any future or colliding maker,
    // including one hidden behind an older member of the same group.
    if (this.db.get(
      "SELECT 1 FROM exchange_spot_orders WHERE symbol = ? AND resting <> '0' AND seq >= ? LIMIT 1",
      symbol, BigInt(incomingId),
    )) throw new Error('Invalid resting order sequence');

    // Group only byte-identical matching inputs. MIN(seq) preserves FIFO and
    // lets the planner validate positivity for every member. Monetary values
    // stay as text until Decimal parses them, even for the group comparison.
    const heads = this.db.all<OrderRow & { repeated: number }>(
      `SELECT CAST(MIN(seq) AS TEXT) AS id, account_id AS accountId, side, price, filled, resting,
              COUNT(*) > 1 AS repeated
         FROM exchange_spot_orders
        WHERE symbol = ? AND resting <> '0'
        GROUP BY side, price, resting, account_id, filled LIMIT ?`, symbol, GROUP_PROBE_LIMIT,
    );
    if (heads.length === GROUP_PROBE_LIMIT) return this.openOrders();
    // An omitted maker can only trade after its group's head is exhausted.
    // If any such head is too small, give the planner the complete book.
    for (const head of heads) {
      if (head.repeated && head.side !== side && Decimal.parse(head.resting).lt(quantity)) {
        return this.openOrders();
      }
    }
    return heads;
  }

  private place(command: PlaceCommand, accountId: string, id: string) {
    const { side, tif } = command;
    const price = Decimal.tryParse(command.limitPrice);
    const quantity = Decimal.tryParse(command.quantity);
    if ((side !== 'BUY' && side !== 'SELL') || !['GTC', 'IOC', 'FOK', 'POST_ONLY'].includes(tif) ||
        price === null || quantity === null || !price.isPositive() || !quantity.isPositive() ||
        !price.isMultipleOf(this.tick) || !quantity.isMultipleOf(this.quantityStep)) {
      return rejected('INVALID_ORDER');
    }
    const notional = price.mul(quantity);
    if (notional.lt(this.minNotional) || Decimal.tryParse(notional.toString()) === null) return rejected('INVALID_ORDER');

    // Admission and the eventual order write run inside the SAME settlement transaction.
    // Check before loading/planning the book to bound work from accounts already at the cap.
    // GTC/POST_ONLY can add a resting row; IOC/FOK never do, so they remain available.
    if ((tif === 'GTC' || tif === 'POST_ONLY') && this.db.get(
      "SELECT 1 FROM exchange_spot_orders WHERE account_id = ? AND resting <> '0' LIMIT 1 OFFSET ?",
      accountId, SPOT_MAX_OPEN_ORDERS_PER_ACCOUNT - 1,
    ) !== undefined) {
      return rejected('OPEN_ORDER_LIMIT_REACHED');
    }

    const book = this.matchingOrders(side, quantity, id);
    const plan = planSpotMatch({ id, accountId, side, quantity: quantity.toString(), limitPrice: price.toString(), tif },
      book.map(({ id, accountId, side, price, resting }) => ({ id, accountId, side, price, sequence: BigInt(id), remaining: resting })));

    const transfers: Transfer[] = [];
    const move = (asset: string, from: SpotBalance, to: SpotBalance, amount: Decimal) => {
      if (amount.isPositive()) transfers.push({ asset, from, to, amount: amount.toString() });
    };
    const { base, quote, symbol } = this.instrument;
    const reserveAsset = side === 'BUY' ? quote : base;
    const available = balance(accountId, 'AVAILABLE');
    const locked = balance(accountId, 'LOCKED');
    if (plan.filled !== '0' || plan.resting !== '0') {
      const required = side === 'BUY' ? notional : quantity;
      if (Decimal.parse(this.ledger.balance(available, reserveAsset)).lt(required)) return rejected('INSUFFICIENT_FUNDS');
      move(reserveAsset, available, locked, required);
    }

    let release = Decimal.parse(plan.cancelled);
    if (side === 'BUY') release = release.mul(price);
    const feeAccount = balance(SPOT_FEE_ACCOUNT, 'AVAILABLE');
    const byId = plan.fills.length > 1 ? new Map(book.map(order => [order.id, order])) : null;
    const fills = plan.fills.map((fill) => {
      const maker = byId ? byId.get(fill.makerId)! : book.find(order => order.id === fill.makerId)!;
      const buyer = side === 'BUY' ? accountId : maker.accountId;
      const seller = side === 'SELL' ? accountId : maker.accountId;
      const size = Decimal.parse(fill.quantity);
      const executionPrice = Decimal.parse(fill.price);
      const value = size.mul(executionPrice);
      const buyerFee = spotFee(size, side === 'BUY' ? 'taker' : 'maker');
      const sellerFee = spotFee(value, side === 'SELL' ? 'taker' : 'maker');
      const baseLocked = balance(seller, 'LOCKED');
      const quoteLocked = balance(buyer, 'LOCKED');
      move(base, baseLocked, balance(buyer, 'AVAILABLE'), size.sub(buyerFee));
      move(base, baseLocked, feeAccount, buyerFee);
      move(quote, quoteLocked, balance(seller, 'AVAILABLE'), value.sub(sellerFee));
      move(quote, quoteLocked, feeAccount, sellerFee);
      if (side === 'BUY') release = release.add(size.mul(price.sub(executionPrice)));
      return { fill, maker, makerFee: side === 'BUY' ? sellerFee : buyerFee, takerFee: side === 'BUY' ? buyerFee : sellerFee };
    });
    if (transfers.length > 0) {
      move(reserveAsset, locked, available, release);
      this.ledger.postBatch(`command:${id}`, transfers);
    }

    const executedAt = this.timestamp();
    for (const { fill, maker } of fills) {
      this.db.run('UPDATE exchange_spot_orders SET resting = ?, filled = ?, updated_at = MAX(updated_at, ?) WHERE seq = ?',
        fill.makerRemaining, Decimal.parse(maker.filled).add(Decimal.parse(fill.quantity)).toString(), executedAt, maker.id);
    }
    this.db.run(
      'INSERT INTO exchange_spot_orders (seq, symbol, account_id, side, price, quantity, filled, resting, cancelled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, symbol, accountId, side, price.toString(), quantity.toString(), plan.filled, plan.resting, plan.cancelled, executedAt, executedAt,
    );
    const trades = fills.map(({ fill, makerFee, takerFee }) => {
      const trade = this.db.get<{ id: string }>(
        'INSERT INTO exchange_spot_trades (symbol, maker_seq, taker_seq, price, quantity, executed_at, maker_fee, taker_fee) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING CAST(id AS TEXT) AS id',
        symbol, fill.makerId, id, fill.price, fill.quantity, executedAt, makerFee.toString(), takerFee.toString(),
      )!;
      return { kind: 'trade', id: trade.id, symbol, price: fill.price, quantity: fill.quantity, takerSide: side, executedAt };
    });
    const events = trades.length || plan.resting !== '0' ? [...trades, { kind: 'book' }] : [];
    return { result: { orderId: id, filled: plan.filled, resting: plan.resting, cancelled: plan.cancelled, reason: plan.reason }, events };
  }

  private timestamp(): number {
    const now = this.now();
    if (!Number.isSafeInteger(now) || now < 0) throw new RangeError('Invalid spot clock');
    return now;
  }

  private cancel(orderId: string, accountId: string, commandId: string) {
    if (!isSpotSequence(orderId)) return rejected('ORDER_NOT_OPEN');
    const { symbol, base, quote } = this.instrument;
    const order = this.db.get<Pick<OrderRow, 'resting' | 'price' | 'side'>>(
      "SELECT resting, price, side FROM exchange_spot_orders WHERE symbol = ? AND account_id = ? AND seq = ? AND resting <> '0'",
      symbol, accountId, orderId,
    );
    if (order === undefined) return rejected('ORDER_NOT_OPEN');
    const remaining = Decimal.parse(order.resting);
    const refund = order.side === 'BUY' ? remaining.mul(Decimal.parse(order.price)) : remaining;
    this.ledger.postBatch(`command:${commandId}`, [{
      asset: order.side === 'BUY' ? quote : base, amount: refund.toString(),
      from: balance(accountId, 'LOCKED'), to: balance(accountId, 'AVAILABLE'),
    }]);
    this.db.run("UPDATE exchange_spot_orders SET cancelled = resting, resting = '0', updated_at = MAX(updated_at, ?) WHERE seq = ?", this.timestamp(), orderId);
    return { result: { orderId, cancelled: order.resting, reason: 'CANCELLED' }, events: [{ kind: 'book' }] };
  }
}

function rejected(reason: string) {
  return { result: { reason }, events: [] };
}
