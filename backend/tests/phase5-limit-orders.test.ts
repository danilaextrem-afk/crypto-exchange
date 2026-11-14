/**
 * Phase 5 M2: DEMO limit orders — reservation, fills at the limit or better, partial fills over
 * time, cancel, replay protection and balance invariants. Order book controlled by the test.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ManualClock } from '../src/common/clock.ts';
import { AppError } from '../src/common/errors.ts';
import { silentLogger } from '../src/common/logger.ts';
import type { DemoConfig, PairRules } from '../src/config/config.ts';
import { openDatabase } from '../src/db/database.ts';
import type { Database } from '../src/db/database.ts';
import { DemoLedger } from '../src/demo-trading/demo-ledger.ts';
import type { PairDirectory, PairExecution, PlaceOrderInput } from '../src/demo-trading/demo-ledger.ts';
import { Decimal } from '../src/common/decimal.ts';
import type { Level } from '../src/order-book/order-book.ts';
import type { ExecutionContext, QuoteFailure } from '../src/spread-engine/quote-service.ts';
import { SpreadEngine } from '../src/spread-engine/spread-engine.ts';
import { D, levels } from './helpers.ts';

const ASKS = levels([['60000.50', '0.1'], ['60001.00', '0.2'], ['60010.00', '0.5']]);
const BIDS = levels([['60000.00', '1'], ['59999.50', '2']]);
const RULES: PairRules = { tickSize: D('0.01'), qtyStep: D('0.000001'), minQty: D('0.00005') };

function demoConfig(overrides: Partial<DemoConfig> = {}): DemoConfig {
  return {
    feePercent: D('0.1'),
    initialQuoteBalance: D('10000'),
    minNotional: D('5'),
    maxNotional: D('100000'),
    defaultMaxSlippagePercent: D('1'),
    maxSlippagePercentLimit: D('10'),
    quotePrecision: 8,
    maxOpenOrders: 50,
    limitPriceBandPercent: D('50'),
    limitCheckMs: 1000,
    futuresMaxOpenPositions: 20,
    futuresMaxMarginSharePercent: D('90'),
    futuresMaxLeverageByPair: {},
    ...overrides,
  };
}

/** A pair whose order book the test controls. */
class StubPair implements PairExecution {
  readonly config = { symbol: 'BTCUSDT', baseAsset: 'BTC', quoteAsset: 'USDT', coinId: 'bitcoin' };
  readonly rules = RULES;
  readonly spread = new SpreadEngine({ bidPercent: D('0.1'), askPercent: D('0.1'), tickSize: RULES.tickSize, maxRawSpreadPercent: D('1'), maxAgeMs: 5000 });
  bids: Level[] = BIDS;
  asks: Level[] = ASKS;
  failure: QuoteFailure | null = null;
  calls = 0;
  readonly clock: ManualClock;
  constructor(clock: ManualClock) {
    this.clock = clock;
  }
  getExecutionContext(): ExecutionContext | QuoteFailure {
    this.calls += 1;
    if (this.failure !== null) return this.failure;
    const bid = this.bids[0];
    const ask = this.asks[0];
    if (bid === undefined || ask === undefined) return { ok: false, reason: 'NO_BOOK', message: 'empty' };
    const now = this.clock.now();
    const result = this.spread.buildQuote({ bid, ask, exchangeTs: now, receivedAt: now, updateId: 7 }, now);
    if (!result.ok) return result;
    return { ok: true, quote: result.quote, rawBids: this.bids, rawAsks: this.asks };
  }
}

function addUser(db: Database, id: string): void {
  db.run("INSERT INTO users (id, email, display_name, password_hash, created_at, updated_at, password_changed_at) VALUES (?, ?, 'T', 'x', 0, 0, 0)", id, `${id}@example.com`);
}

function setup(overrides: Partial<DemoConfig> = {}, dbPath = ':memory:') {
  const clock = new ManualClock();
  const db = openDatabase(dbPath);
  for (const id of ['acc-1', 'acc-2']) addUser(db, id);
  const pair = new StubPair(clock);
  const directory: PairDirectory = { get: (symbol) => (symbol === 'BTCUSDT' ? pair : undefined), defaultPair: pair, symbols: () => ['BTCUSDT'] };
  let n = 0;
  const ledger = new DemoLedger({ db, config: demoConfig(overrides), quoteAsset: 'USDT', pairs: directory, clock, logger: silentLogger, idFactory: () => String(++n) });
  return { ledger, source: pair, clock, db };
}


function balances(ledger: DemoLedger, account = 'acc-1'): Record<string, string> {
  return Object.fromEntries(ledger.getAccount(account).balances.map((b) => [b.asset, b.free]));
}

function expectAppError(fn: () => unknown, code: string): AppError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof AppError, 'expected AppError');
    assert.equal(error.code, code);
    return error;
  }
  assert.fail(`expected ${code}`);
}

const all = { limit: 1000, before: null, symbol: null };

function limit(clientOrderId: string, side: 'BUY' | 'SELL', quantity: string, price: string | null): PlaceOrderInput {
  return { clientOrderId, symbol: null, side, quantity: D(quantity), maxSlippagePercent: null, type: 'LIMIT', limitPrice: price === null ? null : D(price) };
}

function locked(ledger: DemoLedger, account = 'acc-1'): Record<string, string> {
  return Object.fromEntries(ledger.getAccount(account).balances.map((b) => [b.asset, b.locked]));
}

/** The ledger sums to the FREE balance, and locked equals what open orders reserve. */
function assertInvariants(ledger: DemoLedger, db: Database, account = 'acc-1'): void {
  const sums = new Map<string, Decimal>();
  for (const row of db.all<{ asset: string; amount: string }>('SELECT asset, amount FROM demo_ledger WHERE user_id = ?', account)) {
    sums.set(row.asset, (sums.get(row.asset) ?? Decimal.ZERO).add(D(row.amount)));
  }
  const reserved = new Map<string, Decimal>();
  for (const o of ledger.openOrders(account, null)) reserved.set(o.lockedAsset, (reserved.get(o.lockedAsset) ?? Decimal.ZERO).add(D(o.lockedAmount)));
  for (const b of ledger.getAccount(account).balances) {
    assert.equal((sums.get(b.asset) ?? Decimal.ZERO).toString(), D(b.free).toString(), `ledger sum = free for ${b.asset}`);
    assert.equal((reserved.get(b.asset) ?? Decimal.ZERO).toString(), D(b.locked).toString(), `locked = open reservations for ${b.asset}`);
    assert.ok(!D(b.free).isNegative() && !D(b.locked).isNegative());
  }
}

describe('Phase 5: DEMO limit orders', () => {
  it('BUY below the market waits with funds reserved, fills when the price comes, returns the unused rest', () => {
    const { ledger, source, db } = setup();
    const placed = ledger.placeOrder('acc-1', limit('lim-buy-0001', 'BUY', '0.01', '59000'));
    assert.equal(placed.order.status, 'NEW');
    assert.equal(placed.order.type, 'LIMIT');
    assert.equal(placed.order.open, true);
    // 0.01 × 59000 = 590 + fee 0.1 % = 0.59
    assert.equal(placed.order.lockedAmount, '590.59');
    assert.deepEqual(balances(ledger), { USDT: '9409.41', BTC: '0' });
    assert.deepEqual(locked(ledger), { USDT: '590.59', BTC: '0' });
    assertInvariants(ledger, db);
    assert.equal(ledger.matchOpenOrders(), 0, 'price did not come: nothing fills');

    source.bids = levels([['58899', '1']]);
    source.asks = levels([['58900', '1']]); // VeltriX ask = 58900 × 1.001 = 58958.9 ≤ 59000
    assert.equal(ledger.matchOpenOrders(), 1);
    const filled = ledger.getOrder('acc-1', placed.order.orderId);
    assert.equal(filled?.status, 'FILLED');
    assert.equal(filled?.open, false);
    assert.equal(filled?.averagePrice, '58958.9');
    assert.equal(filled?.notional, '589.589');
    assert.equal(filled?.fee, '0.589589');
    assert.equal(filled?.lockedAmount, '0');
    // Paid 590.178589 of the 590.59 reserved; 0.411411 came back.
    assert.deepEqual(balances(ledger), { USDT: '9409.821411', BTC: '0.01' });
    assert.deepEqual(locked(ledger), { USDT: '0', BTC: '0' });
    assert.deepEqual(ledger.openOrders('acc-1', null), []);
    const kinds = ledger.listLedger('acc-1', { limit: 50, before: null }).items.map((e) => e.kind).reverse();
    assert.deepEqual(kinds, ['INITIAL_DEPOSIT', 'ORDER_LOCK', 'ORDER_UNLOCK', 'TRADE', 'TRADE', 'FEE', 'ORDER_UNLOCK']);
    assertInvariants(ledger, db);
    assert.equal(ledger.matchOpenOrders(), 0, 'a filled order never fills again');
  });

  it('marketable part fills at placement at the limit or better; the rest stays open; cancel keeps the fill and returns the reservation', () => {
    const { ledger, db } = setup();
    // VeltriX asks: 60060.51 (0.1), 60061.01 (0.2), 60070.01 (0.5)
    const placed = ledger.placeOrder('acc-1', limit('lim-buy-0002', 'BUY', '0.15', '60060.51'));
    assert.equal(placed.order.status, 'PARTIALLY_FILLED');
    assert.equal(placed.order.open, true);
    assert.equal(placed.order.filledQuantity, '0.1');
    assert.equal(placed.order.remainingQuantity, '0.05');
    assert.deepEqual(placed.order.fills.map((f) => f.price), ['60060.51'], 'the 60061.01 level is beyond the limit');
    assertInvariants(ledger, db);

    const cancelled = ledger.cancelOrder('acc-1', placed.order.orderId);
    assert.equal(cancelled.order.status, 'CANCELLED');
    assert.equal(cancelled.order.filledQuantity, '0.1');
    assert.equal(cancelled.order.lockedAmount, '0');
    const cost = D(placed.order.notional).add(D(placed.order.fee));
    assert.deepEqual(balances(ledger), { USDT: D('10000').sub(cost).toString(), BTC: '0.1' });
    assert.deepEqual(locked(ledger), { USDT: '0', BTC: '0' });
    assertInvariants(ledger, db);
    assert.deepEqual(ledger.cancelOrder('acc-1', placed.order.orderId).order, cancelled.order, 'second cancel: same result, nothing returned twice');
    assertInvariants(ledger, db);
  });

  it('partial fills over time as liquidity appears, one order, several trades', () => {
    const { ledger, source, db } = setup();
    const placed = ledger.placeOrder('acc-1', limit('lim-buy-0003', 'BUY', '0.01', '59000'));
    source.bids = levels([['58899', '1']]);
    source.asks = levels([['58900', '0.004']]);
    ledger.matchOpenOrders();
    let now = ledger.getOrder('acc-1', placed.order.orderId);
    assert.equal(now?.status, 'PARTIALLY_FILLED');
    assert.equal(now?.filledQuantity, '0.004');
    assertInvariants(ledger, db);
    source.bids = levels([['58799', '1']]);
    source.asks = levels([['58800', '1']]);
    ledger.matchOpenOrders();
    now = ledger.getOrder('acc-1', placed.order.orderId);
    assert.equal(now?.status, 'FILLED');
    assert.equal(now?.fills.length, 2);
    assert.equal(ledger.listTrades('acc-1', all).items.length, 2);
    assertInvariants(ledger, db);
  });

  it('SELL limit reserves the coins: they can not be sold twice; fills when the bid reaches the limit', () => {
    const { ledger, source, db } = setup();
    ledger.placeOrder('acc-1', { clientOrderId: 'mkt-buy-0001', symbol: null, side: 'BUY', quantity: D('0.1'), maxSlippagePercent: null });
    const sell = ledger.placeOrder('acc-1', limit('lim-sell-001', 'SELL', '0.1', '61000'));
    assert.equal(sell.order.status, 'NEW');
    assert.deepEqual(locked(ledger), { USDT: '0', BTC: '0.1' });
    assert.equal(balances(ledger).BTC, '0');
    const twice = ledger.placeOrder('acc-1', { clientOrderId: 'mkt-sell-001', symbol: null, side: 'SELL', quantity: D('0.05'), maxSlippagePercent: null });
    assert.equal(twice.order.rejectReason, 'INSUFFICIENT_FUNDS');
    source.asks = levels([['61101', '1']]);
    source.bids = levels([['61100', '1']]); // VeltriX bid = 61100 × 0.999 = 61038.9 ≥ 61000
    assert.equal(ledger.matchOpenOrders(), 1);
    const done = ledger.getOrder('acc-1', sell.order.orderId);
    assert.equal(done?.status, 'FILLED');
    assert.equal(done?.averagePrice, '61038.9');
    assert.deepEqual(locked(ledger), { USDT: '0', BTC: '0' });
    assert.equal(balances(ledger).BTC, '0');
    assertInvariants(ledger, db);
  });

  it('validation: price required, on the tick grid, inside the band; funds; open order limit', () => {
    const { ledger } = setup({ maxOpenOrders: 2 });
    expectAppError(() => ledger.placeOrder('acc-1', limit('lim-val-0001', 'BUY', '0.01', null)), 'INVALID_PRICE');
    expectAppError(() => ledger.placeOrder('acc-1', limit('lim-val-0002', 'BUY', '0.01', '59000.005')), 'INVALID_PRICE');
    const band = expectAppError(() => ledger.placeOrder('acc-1', limit('lim-val-0003', 'BUY', '0.01', '20000')), 'INVALID_PRICE');
    assert.ok(band.details?.min !== undefined);
    expectAppError(() => ledger.placeOrder('acc-1', limit('lim-val-0004', 'BUY', '0.01', '0')), 'INVALID_PRICE');
    expectAppError(() => ledger.placeOrder('acc-1', { ...limit('lim-val-0005', 'BUY', '0.01', '59000'), maxSlippagePercent: D('1') }), 'INVALID_REQUEST');
    expectAppError(() => ledger.placeOrder('acc-1', { clientOrderId: 'lim-val-0006', symbol: null, side: 'BUY', quantity: D('0.01'), maxSlippagePercent: null, limitPrice: D('59000') }), 'INVALID_REQUEST');
    const poor = ledger.placeOrder('acc-1', limit('lim-val-0007', 'BUY', '0.2', '59000'));
    assert.equal(poor.order.status, 'REJECTED');
    assert.equal(poor.order.rejectReason, 'INSUFFICIENT_FUNDS');
    assert.equal(poor.order.lockedAmount, '0');
    assert.deepEqual(balances(ledger), { USDT: '10000', BTC: '0' }, 'a rejected order reserves nothing');
    ledger.placeOrder('acc-1', limit('lim-val-0008', 'BUY', '0.001', '59000'));
    ledger.placeOrder('acc-1', limit('lim-val-0009', 'BUY', '0.001', '59000'));
    expectAppError(() => ledger.placeOrder('acc-1', limit('lim-val-0010', 'BUY', '0.001', '59000')), 'LIMIT_REACHED');
  });

  it('replay: the same clientOrderId never reserves twice; different parameters conflict', () => {
    const { ledger, db } = setup();
    const first = ledger.placeOrder('acc-1', limit('lim-rep-0001', 'BUY', '0.01', '59000'));
    const again = ledger.placeOrder('acc-1', limit('lim-rep-0001', 'BUY', '0.01', '59000'));
    assert.equal(again.replayed, true);
    assert.equal(again.order.orderId, first.order.orderId);
    assert.deepEqual(locked(ledger), { USDT: '590.59', BTC: '0' });
    expectAppError(() => ledger.placeOrder('acc-1', limit('lim-rep-0001', 'BUY', '0.01', '58000')), 'IDEMPOTENCY_CONFLICT');
    expectAppError(() => ledger.placeOrder('acc-1', { clientOrderId: 'lim-rep-0001', symbol: null, side: 'BUY', quantity: D('0.01'), maxSlippagePercent: null }), 'IDEMPOTENCY_CONFLICT');
    assertInvariants(ledger, db);
  });

  it('no live data: orders wait (no fill at an unknown price); placement is refused, not recorded', () => {
    const { ledger, source } = setup();
    const placed = ledger.placeOrder('acc-1', limit('lim-live-001', 'BUY', '0.01', '59000'));
    source.bids = levels([['57999', '1']]);
    source.asks = levels([['58000', '1']]);
    source.failure = { ok: false, reason: 'STALE', message: 'stale' };
    assert.equal(ledger.matchOpenOrders(), 0);
    assert.equal(ledger.getOrder('acc-1', placed.order.orderId)?.status, 'NEW');
    expectAppError(() => ledger.placeOrder('acc-1', limit('lim-live-002', 'BUY', '0.01', '59000')), 'MARKET_DATA_UNAVAILABLE');
    source.failure = null;
    assert.equal(ledger.matchOpenOrders(), 1);
  });

  it('cancel: only own open orders; filled ones can not be cancelled', () => {
    const { ledger } = setup();
    const open = ledger.placeOrder('acc-1', limit('lim-can-0001', 'BUY', '0.01', '59000'));
    expectAppError(() => ledger.cancelOrder('acc-2', open.order.orderId), 'NOT_FOUND');
    const market = ledger.placeOrder('acc-1', { clientOrderId: 'mkt-can-0001', symbol: null, side: 'BUY', quantity: D('0.01'), maxSlippagePercent: null });
    expectAppError(() => ledger.cancelOrder('acc-1', market.order.orderId), 'ORDER_NOT_OPEN');
    assert.equal(market.order.open, false);
    assert.equal(market.order.limitPrice, null);
  });

  it('orders stored before Phase 5 read back with defaults (type MARKET, not open, nothing locked)', () => {
    const { ledger, db } = setup();
    const m = ledger.placeOrder('acc-1', { clientOrderId: 'mkt-old-0001', symbol: null, side: 'BUY', quantity: D('0.01'), maxSlippagePercent: null });
    const legacy = { ...m.order } as Record<string, unknown>;
    for (const key of ['limitPrice', 'open', 'lockedAmount', 'lockedAsset', 'updatedAt']) delete legacy[key];
    db.run('UPDATE demo_orders SET payload = ? WHERE order_id = ?', JSON.stringify(legacy), m.order.orderId);
    const read = ledger.getOrder('acc-1', m.order.orderId);
    assert.equal(read?.open, false);
    assert.equal(read?.lockedAmount, '0');
    assert.equal(read?.lockedAsset, 'USDT');
    assert.equal(read?.updatedAt, m.order.createdAt);
  });
});
