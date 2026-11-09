/**
 * Phase 11: conditional DEMO orders (Stop Loss / Stop-Market, Take Profit, Stop-Limit) and OCO —
 * placement rules, reservation, the trigger on the VeltriX price of the order's side, execution,
 * slippage bound, OCO cancellation and balance invariants. The order book is controlled by the test.
 * VeltriX prices here: ask = raw ask × 1.001 (ceil to tick), bid = raw bid × 0.999 (floor).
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
import type { PairDirectory, PairExecution, PlaceOcoInput, PlaceOrderInput } from '../src/demo-trading/demo-ledger.ts';
import { slippageBound, triggerFor, triggerHit } from '../src/demo-trading/conditional.ts';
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


type Cond = 'STOP_MARKET' | 'STOP_LIMIT' | 'TAKE_PROFIT';
function cond(clientOrderId: string, type: Cond, side: 'BUY' | 'SELL', quantity: string, stop: string, limitPrice: string | null = null, slip: string | null = null): PlaceOrderInput {
  return { clientOrderId, symbol: null, side, quantity: D(quantity), maxSlippagePercent: slip === null ? null : D(slip), type, limitPrice: limitPrice === null ? null : D(limitPrice), stopPrice: D(stop) };
}
function market(clientOrderId: string, side: 'BUY' | 'SELL', quantity: string): PlaceOrderInput {
  return { clientOrderId, symbol: null, side, quantity: D(quantity), maxSlippagePercent: null, type: 'MARKET' };
}
function oco(clientOrderId: string, side: 'BUY' | 'SELL', quantity: string, limitPrice: string, stopPrice: string, stopLimitPrice: string | null = null): PlaceOcoInput {
  return { clientOrderId, symbol: null, side, quantity: D(quantity), maxSlippagePercent: null, limitPrice: D(limitPrice), stopPrice: D(stopPrice), stopLimitPrice: stopLimitPrice === null ? null : D(stopLimitPrice) };
}
/** Moves the whole raw book so that the best bid / ask are these raw prices. */
function moveTo(source: { bids: Level[]; asks: Level[] }, bid: string, ask: string): void {
  source.bids = levels([[bid, '1'], [D(bid).sub(D('0.5')).toString(), '2']]);
  source.asks = levels([[ask, '1'], [D(ask).add(D('0.5')).toString(), '2']]);
}
const status = (ledger: DemoLedger, id: string) => ledger.getOrder('acc-1', id);

describe('Phase 11: conditional order rules (pure)', () => {
  it('direction: Stop Loss sells below / buys above, Take Profit the reverse, Stop-Limit either way; a stop AT the price is refused', () => {
    const p = D('100');
    assert.equal(triggerFor('STOP_MARKET', 'SELL', D('90'), p), 'DOWN');
    assert.equal(triggerFor('STOP_MARKET', 'BUY', D('110'), p), 'UP');
    assert.equal(triggerFor('TAKE_PROFIT', 'SELL', D('110'), p), 'UP');
    assert.equal(triggerFor('TAKE_PROFIT', 'BUY', D('90'), p), 'DOWN');
    assert.equal(triggerFor('STOP_LIMIT', 'SELL', D('110'), p), 'UP');
    assert.equal(triggerFor('STOP_LIMIT', 'SELL', D('90'), p), 'DOWN');
    expectAppError(() => triggerFor('STOP_MARKET', 'SELL', D('110'), p), 'INVALID_PRICE');
    expectAppError(() => triggerFor('TAKE_PROFIT', 'SELL', D('90'), p), 'INVALID_PRICE');
    expectAppError(() => triggerFor('STOP_LIMIT', 'BUY', D('100'), p), 'INVALID_PRICE');
    assert.equal(triggerHit('DOWN', D('90'), D('90')), true);
    assert.equal(triggerHit('DOWN', D('90'), D('90.01')), false);
    assert.equal(triggerHit('UP', D('110'), D('110.5')), true);
  });

  it('the slippage bound moves against the order and stays on the tick grid', () => {
    assert.equal(slippageBound('SELL', D('59000'), D('1'), D('0.01')).toString(), '58410');
    assert.equal(slippageBound('BUY', D('61000'), D('1'), D('0.01')).toString(), '61610');
    assert.equal(slippageBound('BUY', D('100.03'), D('1'), D('0.05')).toString(), '101.05');
  });
});

describe('Phase 11: Stop Loss / Stop-Market', () => {
  it('SELL below the price: reserved, waits, triggers when the bid falls to the stop, fills within the bound', () => {
    const { ledger, source, db, clock } = setup();
    assert.equal(ledger.placeOrder('acc-1', market('mkt-buy-0001', 'BUY', '0.01')).order.status, 'FILLED');
    expectAppError(() => ledger.placeOrder('acc-1', cond('sl-wrong-01', 'STOP_MARKET', 'SELL', '0.01', '60500')), 'INVALID_PRICE');
    const placed = ledger.placeOrder('acc-1', cond('sl-sell-0001', 'STOP_MARKET', 'SELL', '0.01', '59000')).order;
    assert.deepEqual([placed.status, placed.type, placed.open, placed.triggered, placed.trigger, placed.stopPrice, placed.limitPrice], ['NEW', 'STOP_MARKET', true, false, 'DOWN', '59000', '58410']);
    assert.equal(placed.lockedAmount, '0.01');
    assert.deepEqual(locked(ledger), { USDT: '0', BTC: '0.01' });
    assertInvariants(ledger, db);
    assert.equal(ledger.matchOpenOrders(), 0, 'bid 59940 is above the stop: nothing happens');
    assert.equal(status(ledger, placed.orderId)?.triggered, false);
    clock.advance(1000);
    moveTo(source, '59050', '59060'); // VeltriX bid = 59050 × 0.999 = 58990.95 ≤ 59000
    assert.equal(ledger.matchOpenOrders(), 1);
    const done = status(ledger, placed.orderId)!;
    assert.deepEqual([done.status, done.triggered, done.open], ['FILLED', true, false]);
    assert.ok(done.triggeredAt !== null);
    assert.equal(done.filledQuantity, '0.01');
    assert.ok(D(done.averagePrice ?? '0').gte(D('58410')), 'never below the slippage bound');
    assert.deepEqual(locked(ledger), { USDT: '0', BTC: '0' });
    assertInvariants(ledger, db);
  });

  it('a gap below the slippage bound does not sell at any price: the order waits at the bound', () => {
    const { ledger, source, db } = setup();
    ledger.placeOrder('acc-1', market('mkt-buy-0002', 'BUY', '0.01'));
    const placed = ledger.placeOrder('acc-1', cond('sl-gap-00001', 'STOP_MARKET', 'SELL', '0.01', '59000')).order;
    moveTo(source, '50000', '50010'); // crash far below 58410
    ledger.matchOpenOrders();
    const after = status(ledger, placed.orderId)!;
    assert.deepEqual([after.status, after.triggered, after.open, after.filledQuantity], ['NEW', true, true, '0']);
    assertInvariants(ledger, db);
    moveTo(source, '58600', '58610'); // VeltriX bid 58541.4 ≥ 58410: now it fills
    ledger.matchOpenOrders();
    assert.equal(status(ledger, placed.orderId)?.status, 'FILLED');
    assertInvariants(ledger, db);
  });

  it('BUY above the price (breakout): reserves quantity × bound + fee, triggers when the ask rises', () => {
    const { ledger, source, db } = setup();
    const placed = ledger.placeOrder('acc-1', cond('sl-buy-0001', 'STOP_MARKET', 'BUY', '0.01', '61000')).order;
    // bound 61000 × 1.01 = 61610; 0.01 × 61610 = 616.1 + fee 0.6161 → 616.7161
    assert.deepEqual([placed.trigger, placed.limitPrice, placed.lockedAmount], ['UP', '61610', '616.7161']);
    assert.equal(ledger.matchOpenOrders(), 0);
    moveTo(source, '60940', '60950'); // ask 60950 × 1.001 = 61010.95 ≥ 61000
    ledger.matchOpenOrders();
    const done = status(ledger, placed.orderId)!;
    assert.equal(done.status, 'FILLED');
    assert.ok(D(done.averagePrice ?? '0').lte(D('61610')));
    assert.deepEqual(locked(ledger), { USDT: '0', BTC: '0' });
    assertInvariants(ledger, db);
  });

  it('insufficient funds → REJECTED, nothing reserved; no position → a SELL stop is rejected too', () => {
    const { ledger, db } = setup();
    const big = ledger.placeOrder('acc-1', cond('sl-big-00001', 'STOP_MARKET', 'BUY', '1', '61000')).order;
    assert.deepEqual([big.status, big.rejectReason, big.open], ['REJECTED', 'INSUFFICIENT_FUNDS', false]);
    const naked = ledger.placeOrder('acc-1', cond('sl-naked-001', 'STOP_MARKET', 'SELL', '0.01', '59000')).order;
    assert.deepEqual([naked.status, naked.rejectReason], ['REJECTED', 'INSUFFICIENT_FUNDS']);
    assert.deepEqual(locked(ledger), { USDT: '0', BTC: '0' });
    assertInvariants(ledger, db);
  });
});

describe('Phase 11: Take Profit and Stop-Limit', () => {
  it('Take Profit SELL above the price fills when the bid rises to it', () => {
    const { ledger, source, db } = setup();
    ledger.placeOrder('acc-1', market('mkt-buy-0003', 'BUY', '0.01'));
    expectAppError(() => ledger.placeOrder('acc-1', cond('tp-wrong-01', 'TAKE_PROFIT', 'SELL', '0.01', '59000')), 'INVALID_PRICE');
    const tp = ledger.placeOrder('acc-1', cond('tp-sell-0001', 'TAKE_PROFIT', 'SELL', '0.01', '61000')).order;
    assert.equal(tp.trigger, 'UP');
    moveTo(source, '61100', '61110'); // bid 61038.9
    ledger.matchOpenOrders();
    assert.equal(status(ledger, tp.orderId)?.status, 'FILLED');
    assertInvariants(ledger, db);
  });

  it('Stop-Limit: after the trigger it is a limit — it does NOT fill below its limit, then fills when the price comes back', () => {
    const { ledger, source, db } = setup();
    ledger.placeOrder('acc-1', market('mkt-buy-0004', 'BUY', '0.01'));
    expectAppError(() => ledger.placeOrder('acc-1', cond('stl-nolim-01', 'STOP_LIMIT', 'SELL', '0.01', '59000')), 'INVALID_PRICE');
    const sl = ledger.placeOrder('acc-1', cond('stl-sell-001', 'STOP_LIMIT', 'SELL', '0.01', '59000', '58950')).order;
    assert.deepEqual([sl.trigger, sl.limitPrice], ['DOWN', '58950']);
    moveTo(source, '58000', '58010'); // bid 57942 — triggered, below the 58950 limit
    ledger.matchOpenOrders();
    assert.deepEqual([status(ledger, sl.orderId)?.triggered, status(ledger, sl.orderId)?.status], [true, 'NEW']);
    moveTo(source, '59020', '59030'); // bid 58960.98 ≥ 58950
    ledger.matchOpenOrders();
    assert.equal(status(ledger, sl.orderId)?.status, 'FILLED');
    assertInvariants(ledger, db);
  });

  it('an untriggered BUY Stop-Limit with its limit above the market is NOT filled before the trigger', () => {
    const { ledger, db } = setup();
    const o = ledger.placeOrder('acc-1', cond('stl-buy-0001', 'STOP_LIMIT', 'BUY', '0.01', '61000', '61100')).order;
    assert.equal(ledger.matchOpenOrders(), 0, 'ask 60060.51 is under the 61100 limit, but the stop 61000 is not reached');
    assert.deepEqual([status(ledger, o.orderId)?.status, status(ledger, o.orderId)?.triggered], ['NEW', false]);
    assertInvariants(ledger, db);
  });

  it('cancel returns the reservation; replay returns the same order; a changed replay conflicts', () => {
    const { ledger, db } = setup();
    ledger.placeOrder('acc-1', market('mkt-buy-0005', 'BUY', '0.01'));
    const first = ledger.placeOrder('acc-1', cond('sl-replay-01', 'STOP_MARKET', 'SELL', '0.01', '59000'));
    const again = ledger.placeOrder('acc-1', cond('sl-replay-01', 'STOP_MARKET', 'SELL', '0.01', '59000'));
    assert.equal(again.replayed, true);
    assert.deepEqual(again.order, first.order);
    expectAppError(() => ledger.placeOrder('acc-1', cond('sl-replay-01', 'STOP_MARKET', 'SELL', '0.01', '58000')), 'IDEMPOTENCY_CONFLICT');
    const cancelled = ledger.cancelOrder('acc-1', first.order.orderId).order;
    assert.equal(cancelled.status, 'CANCELLED');
    assert.deepEqual(locked(ledger), { USDT: '0', BTC: '0' });
    assertInvariants(ledger, db);
  });
});

describe('Phase 11: OCO', () => {
  it('SELL OCO: ONE reservation for both legs; the take-profit fill cancels the stop leg', () => {
    const { ledger, source, db } = setup();
    ledger.placeOrder('acc-1', market('mkt-buy-0006', 'BUY', '0.01'));
    const out = ledger.placeOcoOrder('acc-1', oco('oco-sell-001', 'SELL', '0.01', '61000', '59000'));
    const [lim, stop] = out.orders;
    assert.ok(lim !== undefined && stop !== undefined);
    assert.deepEqual([lim.type, stop.type, lim.ocoGroupId === stop.ocoGroupId, stop.clientOrderId], ['LIMIT', 'STOP_MARKET', true, 'oco-sell-001-stop']);
    assert.deepEqual([lim.lockedAmount, stop.lockedAmount], ['0.01', '0']);
    assert.deepEqual(locked(ledger), { USDT: '0', BTC: '0.01' }, 'not 0.02: one reservation');
    assertInvariants(ledger, db);
    moveTo(source, '61100', '61110');
    ledger.matchOpenOrders();
    assert.equal(status(ledger, lim.orderId)?.status, 'FILLED');
    assert.equal(status(ledger, stop.orderId)?.status, 'CANCELLED');
    assert.deepEqual(locked(ledger), { USDT: '0', BTC: '0' });
    assertInvariants(ledger, db);
  });

  it('SELL OCO: the stop triggers → the limit leg is cancelled, the reservation moves to the stop leg, which fills', () => {
    const { ledger, source, db } = setup();
    ledger.placeOrder('acc-1', market('mkt-buy-0007', 'BUY', '0.01'));
    const [lim, stop] = ledger.placeOcoOrder('acc-1', oco('oco-sell-002', 'SELL', '0.01', '61000', '59000')).orders;
    moveTo(source, '59050', '59060');
    ledger.matchOpenOrders();
    assert.equal(status(ledger, lim!.orderId)?.status, 'CANCELLED');
    const s = status(ledger, stop!.orderId)!;
    assert.deepEqual([s.status, s.triggered], ['FILLED', true]);
    assert.deepEqual(locked(ledger), { USDT: '0', BTC: '0' });
    assertInvariants(ledger, db);
  });

  it('cancelling one leg cancels both and returns the funds; wrong price sides are refused; replay returns both legs', () => {
    const { ledger, db } = setup();
    ledger.placeOrder('acc-1', market('mkt-buy-0008', 'BUY', '0.01'));
    expectAppError(() => ledger.placeOcoOrder('acc-1', oco('oco-wrong-01', 'SELL', '0.01', '59000', '61000')), 'INVALID_PRICE');
    const out = ledger.placeOcoOrder('acc-1', oco('oco-sell-003', 'SELL', '0.01', '61000', '59000', '58900'));
    assert.equal(out.orders[1]?.type, 'STOP_LIMIT');
    const replay = ledger.placeOcoOrder('acc-1', oco('oco-sell-003', 'SELL', '0.01', '61000', '59000', '58900'));
    assert.equal(replay.replayed, true);
    assert.equal(replay.orders.length, 2);
    ledger.cancelOrder('acc-1', out.orders[1]!.orderId);
    assert.equal(status(ledger, out.orders[0]!.orderId)?.status, 'CANCELLED');
    assert.deepEqual(locked(ledger), { USDT: '0', BTC: '0' });
    assert.equal(ledger.openOrders('acc-1', null).length, 0);
    assertInvariants(ledger, db);
  });

  it('BUY OCO reserves for the more expensive leg and keeps the invariants through a stop fill', () => {
    const { ledger, source, db } = setup();
    const [lim, stop] = ledger.placeOcoOrder('acc-1', oco('oco-buy-0001', 'BUY', '0.01', '59000', '61000')).orders;
    // the stop leg's bound 61610 is the more expensive one: 616.1 + 0.6161
    assert.equal(lim!.lockedAmount, '616.7161');
    moveTo(source, '60940', '60950');
    ledger.matchOpenOrders();
    assert.equal(status(ledger, lim!.orderId)?.status, 'CANCELLED');
    assert.equal(status(ledger, stop!.orderId)?.status, 'FILLED');
    assert.deepEqual(locked(ledger), { USDT: '0', BTC: '0' });
    assertInvariants(ledger, db);
  });
});
