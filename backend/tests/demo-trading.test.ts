import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { ManualClock } from '../src/common/clock.ts';
import { AppError } from '../src/common/errors.ts';
import { silentLogger } from '../src/common/logger.ts';
import type { DemoConfig, PairRules } from '../src/config/config.ts';
import { openDatabase } from '../src/db/database.ts';
import type { Database } from '../src/db/database.ts';
import { DemoLedger } from '../src/demo-trading/demo-ledger.ts';
import type { PairDirectory, PairExecution, PlaceOrderInput } from '../src/demo-trading/demo-ledger.ts';
import { applyFillToPosition } from '../src/demo-trading/execution.ts';
import type { Level } from '../src/order-book/order-book.ts';
import { PortfolioService } from '../src/portfolio/portfolio-service.ts';
import { QuoteService } from '../src/spread-engine/quote-service.ts';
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

function order(clientOrderId: string, side: 'BUY' | 'SELL', quantity: string, maxSlippagePercent: string | null = null): PlaceOrderInput {
  return { clientOrderId, symbol: null, side, quantity: D(quantity), maxSlippagePercent: maxSlippagePercent === null ? null : D(maxSlippagePercent) };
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

describe('Demo trading: execution against depth', () => {
  it('new accounts start with the configured virtual balance', () => {
    const { ledger } = setup();
    assert.equal(ledger.getAccount('acc-1').mode, 'DEMO');
    assert.deepEqual(balances(ledger), { BTC: '0', USDT: '10000' });
  });

  it('fills a market buy across several levels at VeltriX prices, with fee and exact balances', () => {
    const { ledger } = setup();
    const { order: o, replayed, balances: after } = ledger.placeMarketOrder('acc-1', order('cid-0001', 'BUY', '0.15'));
    assert.equal(replayed, false);
    assert.equal(o.status, 'FILLED');
    assert.equal(o.mode, 'DEMO');
    assert.ok(o.orderId.startsWith('demo_ord_'));
    assert.deepEqual(o.fills.map((f) => [f.quantity, f.price, f.marketPrice]), [
      ['0.1', '60060.51', '60000.5'], // 60000.50 * 1.001 = 60060.5005 -> rounded up to the tick
      ['0.05', '60061.01', '60001'],
    ]);
    assert.ok(o.fills.every((f) => f.mode === 'DEMO' && f.tradeId.startsWith('demo_trd_')));
    assert.equal(o.filledQuantity, '0.15');
    assert.equal(o.remainingQuantity, '0');
    assert.equal(o.notional, '9009.1015');
    assert.equal(o.fee, '9.0091015');
    assert.equal(o.feeAsset, 'USDT');
    assert.equal(o.averagePrice, '60060.67666667');
    assert.equal(o.spreadCost, '9.0015');
    assert.equal(o.marketNotional, '9000.1');
    assert.equal(o.baseDelta, '0.15');
    assert.equal(o.quoteDelta, '-9018.1106015');
    assert.deepEqual(Object.fromEntries(after.map((b) => [b.asset, b.free])), { BTC: '0.15', USDT: '981.8893985' });
    assert.deepEqual(balances(ledger), { BTC: '0.15', USDT: '981.8893985' });
  });

  it('sells at the VeltriX bid (rounded down) and pays the fee out of the proceeds', () => {
    const { ledger } = setup();
    ledger.placeMarketOrder('acc-1', order('cid-buy-1', 'BUY', '0.1'));
    assert.deepEqual(balances(ledger), { BTC: '0.1', USDT: '3987.942949' });
    const { order: o } = ledger.placeMarketOrder('acc-1', order('cid-sell-1', 'SELL', '0.1'));
    assert.equal(o.status, 'FILLED');
    assert.equal(o.fills[0]?.price, '59940');
    assert.equal(o.notional, '5994');
    assert.equal(o.fee, '5.994');
    assert.equal(o.quoteDelta, '5988.006');
    assert.deepEqual(balances(ledger), { BTC: '0', USDT: '9975.948949' });
  });

  it('partially fills when the visible depth runs out and cancels the rest', () => {
    const { ledger } = setup({ initialQuoteBalance: D('50000') });
    const { order: o } = ledger.placeMarketOrder('acc-1', order('cid-part-1', 'BUY', '1'));
    assert.equal(o.status, 'PARTIALLY_FILLED');
    assert.equal(o.filledQuantity, '0.8');
    assert.equal(o.remainingQuantity, '0.2');
    assert.equal(o.fills.length, 3);
    assert.equal(o.notional, '48053.258');
    assert.ok(o.note?.includes('partially filled'));
    assert.deepEqual(balances(ledger), { BTC: '0.8', USDT: '1898.688742' });
  });

  it('partially fills when the next level would exceed the slippage limit', () => {
    const { ledger } = setup({ initialQuoteBalance: D('50000') });
    const { order: o } = ledger.placeMarketOrder('acc-1', order('cid-slip-1', 'BUY', '0.5', '0.01'));
    assert.equal(o.status, 'PARTIALLY_FILLED');
    assert.equal(o.filledQuantity, '0.3');
    assert.equal(o.maxSlippagePercent, '0.01');
    assert.equal(o.fills[o.fills.length - 1]?.price, '60061.01');
  });

  it('respects the quantity step of each level (never fills dust below the step)', () => {
    const { ledger, source } = setup();
    source.asks = levels([['60000.50', '0.0000005'], ['60001.00', '1']]);
    const { order: o } = ledger.placeMarketOrder('acc-1', order('cid-dust-1', 'BUY', '0.01'));
    assert.equal(o.fills.length, 1);
    assert.equal(o.fills[0]?.marketPrice, '60001');
  });
});

describe('Demo trading: balance checks', () => {
  it('rejects a buy without enough virtual USDT and changes nothing', () => {
    const { ledger } = setup();
    const { order: o } = ledger.placeMarketOrder('acc-1', order('cid-nofunds-1', 'BUY', '0.2'));
    assert.equal(o.status, 'REJECTED');
    assert.equal(o.rejectReason, 'INSUFFICIENT_FUNDS');
    assert.equal(o.filledQuantity, '0');
    assert.equal(o.notional, '0');
    assert.equal(o.fills.length, 0);
    assert.deepEqual(balances(ledger), { BTC: '0', USDT: '10000' });
    assert.equal(ledger.listTrades('acc-1', all).items.length, 0);
  });

  it('includes the fee in the funds check', () => {
    const { ledger } = setup({ initialQuoteBalance: D('6006.051') }); // exactly the notional of 0.1 BTC, fee not covered
    assert.equal(ledger.placeMarketOrder('acc-1', order('cid-fee-1', 'BUY', '0.1')).order.rejectReason, 'INSUFFICIENT_FUNDS');
  });

  it('rejects a sell without enough virtual BTC', () => {
    const { ledger } = setup();
    assert.equal(ledger.placeMarketOrder('acc-1', order('cid-nobtc-1', 'SELL', '0.01')).order.rejectReason, 'INSUFFICIENT_FUNDS');
    assert.deepEqual(balances(ledger), { BTC: '0', USDT: '10000' });
  });

  it('enforces minimum and maximum order value', () => {
    const { ledger } = setup({ maxNotional: D('5000') });
    assert.equal(ledger.placeMarketOrder('acc-1', order('cid-min-1', 'BUY', '0.00005')).order.rejectReason, 'BELOW_MIN_NOTIONAL');
    assert.equal(ledger.placeMarketOrder('acc-1', order('cid-max-1', 'BUY', '0.1')).order.rejectReason, 'ABOVE_MAX_NOTIONAL');
    assert.deepEqual(balances(ledger), { BTC: '0', USDT: '10000' });
  });

  it('validates the quantity, slippage and symbol before touching market data', () => {
    const { ledger, source } = setup();
    for (const q of ['0', '-1', '0.0000001', '0.00001']) {
      expectAppError(() => ledger.placeMarketOrder('acc-1', order(`cid-q-${q}`, 'BUY', q)), 'INVALID_QUANTITY');
    }
    expectAppError(() => ledger.placeMarketOrder('acc-1', order('cid-slip-x', 'BUY', '0.01', '50')), 'INVALID_REQUEST');
    expectAppError(() => ledger.placeMarketOrder('acc-1', { ...order('cid-sym-x1', 'BUY', '0.01'), symbol: 'ETHUSDT' }), 'UNKNOWN_SYMBOL');
    assert.equal(source.calls, 0);
  });
});

describe('Demo trading: replay protection', () => {
  it('executes a clientOrderId only once and replays the stored result', () => {
    const { ledger } = setup();
    const first = ledger.placeMarketOrder('acc-1', order('cid-same-1', 'BUY', '0.01'));
    const second = ledger.placeMarketOrder('acc-1', order('cid-same-1', 'BUY', '0.01'));
    assert.equal(second.replayed, true);
    assert.deepEqual(second.order, first.order, 'the stored order is returned exactly');
    assert.equal(ledger.listOrders('acc-1', all).items.length, 1);
    assert.equal(ledger.listTrades('acc-1', all).items.length, 1);
    assert.deepEqual(balances(ledger), { BTC: '0.01', USDT: '9398.7942949' });
  });

  it('refuses to reuse a clientOrderId with different parameters', () => {
    const { ledger } = setup();
    ledger.placeMarketOrder('acc-1', order('cid-dup-1', 'BUY', '0.01'));
    const error = expectAppError(() => ledger.placeMarketOrder('acc-1', order('cid-dup-1', 'BUY', '0.02')), 'IDEMPOTENCY_CONFLICT');
    assert.equal(error.httpStatus, 409);
    assert.equal(ledger.listOrders('acc-1', all).items.length, 1);
  });

  it('replays rejected orders too (a retry needs a new clientOrderId)', () => {
    const { ledger } = setup();
    ledger.placeMarketOrder('acc-1', order('cid-rej-1', 'BUY', '1'));
    const replay = ledger.placeMarketOrder('acc-1', order('cid-rej-1', 'BUY', '1'));
    assert.equal(replay.replayed, true);
    assert.equal(replay.order.status, 'REJECTED');
  });

  it('clientOrderIds are scoped per account', () => {
    const { ledger } = setup();
    ledger.placeMarketOrder('acc-1', order('cid-shared-1', 'BUY', '0.01'));
    assert.equal(ledger.placeMarketOrder('acc-2', order('cid-shared-1', 'BUY', '0.01')).replayed, false);
  });
});

describe('Demo trading: stale market data guard', () => {
  it('refuses to execute on stale data and records nothing, so the same key can be retried', () => {
    const { ledger, source } = setup();
    source.failure = { ok: false, reason: 'STALE', message: 'Market data is stale' };
    const error = expectAppError(() => ledger.placeMarketOrder('acc-1', order('cid-stale-1', 'BUY', '0.01')), 'MARKET_DATA_UNAVAILABLE');
    assert.equal(error.httpStatus, 503);
    assert.deepEqual(error.details, { reason: 'STALE', symbol: 'BTCUSDT' });
    assert.equal(ledger.listOrders('acc-1', all).items.length, 0);
    assert.deepEqual(balances(ledger), { BTC: '0', USDT: '10000' });
    source.failure = null;
    assert.equal(ledger.placeMarketOrder('acc-1', order('cid-stale-1', 'BUY', '0.01')).order.status, 'FILLED');
  });

  it('refuses to execute when there is no book side', () => {
    const { ledger, source } = setup();
    source.asks = [];
    expectAppError(() => ledger.placeMarketOrder('acc-1', order('cid-empty-1', 'BUY', '0.01')), 'MARKET_DATA_UNAVAILABLE');
  });

  it('stores the quote the order was executed against', () => {
    const { ledger } = setup();
    const { order: o } = ledger.placeMarketOrder('acc-1', order('cid-q-ctx-1', 'BUY', '0.01'));
    assert.deepEqual(o.executedQuote, { bid: '59940', ask: '60060.51', rawBid: '60000', rawAsk: '60000.5', updateId: 7 });
  });
});

describe('Demo trading: atomicity (one database transaction per order)', () => {
  it('a failure while reading market data changes nothing and records nothing', () => {
    const { ledger, source } = setup();
    ledger.placeMarketOrder('acc-1', order('cid-ok-0001', 'BUY', '0.01'));
    const before = balances(ledger);
    source.getExecutionContext = () => {
      throw new Error('market data source crashed');
    };
    assert.throws(() => ledger.placeMarketOrder('acc-1', order('cid-crash-01', 'BUY', '0.01')), /crashed/);
    assert.deepEqual(balances(ledger), before);
    assert.equal(ledger.listOrders('acc-1', all).items.length, 1);
    assert.equal(ledger.listTrades('acc-1', all).items.length, 1);
  });

  it('a failure AFTER balances were written rolls everything back, and the key stays free', () => {
    const { ledger, db } = setup();
    ledger.setEvents({
      onOrderExecuted: () => {
        throw new Error('notification store failed');
      },
    });
    assert.throws(() => ledger.placeMarketOrder('acc-1', order('cid-late-01', 'BUY', '0.01')), /notification store failed/);
    assert.deepEqual(balances(ledger), { BTC: '0', USDT: '10000' });
    for (const table of ['demo_orders', 'demo_trades', 'demo_positions']) {
      assert.equal(Number(db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)?.n), 0, table);
    }
    assert.equal(Number(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM demo_ledger WHERE kind <> 'INITIAL_DEPOSIT'")?.n), 0);
    ledger.setEvents({});
    assert.equal(ledger.placeMarketOrder('acc-1', order('cid-late-01', 'BUY', '0.01')).order.status, 'FILLED');
  });

  it('balances always equal the sum of ledger entries and of recorded order changes', () => {
    const { ledger } = setup({ initialQuoteBalance: D('30000') });
    const sides: Array<'BUY' | 'SELL'> = ['BUY', 'BUY', 'SELL', 'BUY', 'SELL', 'SELL', 'SELL', 'BUY'];
    sides.forEach((side, i) => ledger.placeMarketOrder('acc-1', order(`cid-sum-${String(i).padStart(4, '0')}`, side, '0.05')));
    let base = D('0');
    let quote = D('30000');
    for (const o of ledger.listOrders('acc-1', all).items) {
      base = base.add(D(o.baseDelta));
      quote = quote.add(D(o.quoteDelta));
      if (o.status === 'REJECTED') assert.equal(o.baseDelta, '0');
    }
    assert.deepEqual(balances(ledger), { BTC: base.toString(), USDT: quote.toString() });
    const sums = new Map<string, ReturnType<typeof D>>();
    for (const e of ledger.listLedger('acc-1', { limit: 1000, before: null }).items) sums.set(e.asset, (sums.get(e.asset) ?? D('0')).add(D(e.amount)));
    assert.equal(sums.get('BTC')?.toString(), base.toString());
    assert.equal(sums.get('USDT')?.toString(), quote.toString());
  });
});

describe('Demo trading: concurrency', () => {
  it('50 simultaneous buys: exactly the affordable ones fill and the balance never goes negative', async () => {
    const { ledger } = setup();
    const results = await Promise.all(
      Array.from({ length: 50 }, async (_, i) => ledger.placeMarketOrder('acc-1', order(`cid-par-${String(i).padStart(3, '0')}`, 'BUY', '0.01'))),
    );
    // each order costs 600.6051 + 0.6006051 fee = 601.2057051 USDT; 10000 / 601.2057051 = 16.6
    assert.equal(results.filter((r) => r.order.status === 'FILLED').length, 16);
    assert.equal(results.filter((r) => r.order.rejectReason === 'INSUFFICIENT_FUNDS').length, 34);
    assert.deepEqual(balances(ledger), { BTC: '0.16', USDT: '380.7087184' });
    assert.equal(ledger.listTrades('acc-1', all).items.length, 16);
  });

  it('the same clientOrderId sent 20 times at once executes exactly once', async () => {
    const { ledger } = setup();
    const results = await Promise.all(Array.from({ length: 20 }, async () => ledger.placeMarketOrder('acc-1', order('cid-burst-1', 'BUY', '0.01'))));
    assert.equal(results.filter((r) => !r.replayed).length, 1);
    assert.equal(new Set(results.map((r) => r.order.orderId)).size, 1);
    assert.equal(balances(ledger).BTC, '0.01');
  });
});

describe('Demo trading: history, persistence and reset', () => {
  it('lists orders newest first with cursor pagination; orders are private to their account', () => {
    const { ledger, clock } = setup();
    for (let i = 0; i < 3; i++) {
      ledger.placeMarketOrder('acc-1', order(`cid-hist-${i}`, 'BUY', '0.001'));
      clock.advance(1000);
    }
    const page = ledger.listOrders('acc-1', { limit: 2, before: null, symbol: null });
    assert.deepEqual(page.items.map((o) => o.clientOrderId), ['cid-hist-2', 'cid-hist-1']);
    const rest = ledger.listOrders('acc-1', { limit: 2, before: Number(page.nextCursor), symbol: null });
    assert.deepEqual(rest.items.map((o) => o.clientOrderId), ['cid-hist-0']);
    assert.equal(rest.nextCursor, null);
    const first = page.items[0];
    assert.ok(first !== undefined);
    assert.equal(ledger.getOrder('acc-1', first.orderId)?.clientOrderId, 'cid-hist-2');
    assert.equal(ledger.getOrder('acc-1', 'missing'), null);
    assert.equal(ledger.getOrder('acc-2', first.orderId), null, 'orders are private to their account');
  });

  it('survives a restart: balances and history come back from the database file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'veltrix-db-'));
    const path = join(dir, 'test.db');
    try {
      const first = setup({}, path);
      first.ledger.placeMarketOrder('acc-1', order('cid-persist-1', 'BUY', '0.01'));
      const expected = balances(first.ledger);
      first.db.close();
      const db = openDatabase(path);
      const pair = new StubPair(new ManualClock());
      const reopened = new DemoLedger({ db, config: demoConfig(), quoteAsset: 'USDT', pairs: { get: () => pair, defaultPair: pair, symbols: () => ['BTCUSDT'] }, clock: new ManualClock(), logger: silentLogger });
      assert.deepEqual(balances(reopened), expected);
      assert.equal(reopened.listOrders('acc-1', all).items[0]?.clientOrderId, 'cid-persist-1');
      assert.equal(reopened.placeMarketOrder('acc-1', order('cid-persist-1', 'BUY', '0.01')).replayed, true, 'idempotency survives restarts');
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reset wipes history and positions and credits the initial balance again', () => {
    const { ledger } = setup();
    ledger.placeMarketOrder('acc-1', order('cid-reset-01', 'BUY', '0.01'));
    const account = ledger.resetAccount('acc-1');
    assert.deepEqual(Object.fromEntries(account.balances.map((b) => [b.asset, b.free])), { USDT: '10000', BTC: '0' });
    assert.equal(ledger.listOrders('acc-1', all).items.length, 0);
    assert.deepEqual(ledger.listLedger('acc-1', { limit: 10, before: null }).items.map((e) => e.kind), ['RESET']);
    assert.deepEqual(ledger.positions('acc-1'), []);
    assert.equal(ledger.placeMarketOrder('acc-1', order('cid-reset-01', 'BUY', '0.01')).replayed, false, 'keys are free again after a reset');
  });
});

describe('Portfolio: average cost and P&L', () => {
  it('position accounting: buy fees go into the cost, sell fees reduce the proceeds', () => {
    const precision = 8;
    let p = { quantity: D('0'), costBasis: D('0'), realizedPnl: D('0') };
    p = applyFillToPosition(p, { side: 'BUY', quantity: D('1'), notional: D('100'), fee: D('0.1') }, precision);
    p = applyFillToPosition(p, { side: 'BUY', quantity: D('1'), notional: D('200'), fee: D('0.2') }, precision);
    assert.equal(p.costBasis.toString(), '300.3');
    p = applyFillToPosition(p, { side: 'SELL', quantity: D('0.5'), notional: D('100'), fee: D('0.1') }, precision);
    // cost of the sold half of a coin = 300.3 * 0.5 / 2 = 75.075; proceeds 99.9 -> +24.825
    assert.equal(p.realizedPnl.toString(), '24.825');
    assert.equal(p.quantity.toString(), '1.5');
    assert.equal(p.costBasis.toString(), '225.225');
    p = applyFillToPosition(p, { side: 'SELL', quantity: D('1.5'), notional: D('150'), fee: D('0.15') }, precision);
    assert.equal(p.quantity.toString(), '0');
    assert.equal(p.costBasis.toString(), '0', 'closing a position leaves no dust in the cost');
    assert.equal(p.realizedPnl.toString(), '-50.55');
  });

  it('values positions at the VeltriX bid and reports exact totals', () => {
    const { ledger, source, clock, db } = setup();
    ledger.placeMarketOrder('acc-1', order('cid-pf-0001', 'BUY', '0.1'));
    const market = {
      getState: () => ({ status: 'live', symbol: 'BTCUSDT', synced: true, lastUpdateId: 7, lastDataAt: clock.now(), ageMs: 0, exchangeTs: clock.now(), reconnects: 0, resyncs: 0, counters: { snapshots: 1, deltas: 0, ignoredStale: 0, ignoredUnsynced: 0, invalid: 0 } }) as const,
      getTopOfBook: () => {
        const bid = source.bids[0];
        const ask = source.asks[0];
        return bid && ask ? { bid, ask, updateId: 7, exchangeTs: clock.now(), receivedAt: clock.now() } : null;
      },
      getBookSnapshot: () => null,
    };
    const quotes = new QuoteService(market, source.spread, clock, 50);
    const portfolio = new PortfolioService({ ledger, marks: { quoteFor: (asset) => (asset === 'BTC' ? { symbol: 'BTCUSDT', quotes } : undefined) }, config: demoConfig(), quoteAsset: 'USDT', db, clock });
    const view = portfolio.get('acc-1');
    assert.equal(view.mode, 'DEMO');
    assert.equal(view.cash, '3987.942949');
    const btc = view.positions[0];
    assert.ok(btc !== undefined);
    assert.equal(btc.quantity, '0.1');
    assert.equal(btc.costBasis, '6012.057051', 'notional 6006.051 + fee 6.006051');
    assert.equal(btc.averageCost, '60120.57051');
    assert.equal(btc.markPrice, '59940');
    assert.equal(btc.marketValue, '5994');
    assert.equal(btc.unrealizedPnl, '-18.057051');
    assert.equal(btc.unrealizedPnlPercent, '-0.3');
    assert.equal(view.totals.equity, '9981.942949');
    assert.equal(view.totals.totalPnl, '-18.057051', 'equity - initial balance = the spread and fee paid');
    assert.equal(view.totals.feesPaid, '6.006051');
    assert.equal(view.pricesComplete, true);
  });

  it('never estimates a value without a live price', () => {
    const { ledger, clock, db } = setup();
    ledger.placeMarketOrder('acc-1', order('cid-pf-0002', 'BUY', '0.01'));
    const quotes = { getQuote: () => ({ ok: false, reason: 'STALE', message: 'stale' }) } as unknown as QuoteService;
    const portfolio = new PortfolioService({ ledger, marks: { quoteFor: () => ({ symbol: 'BTCUSDT', quotes }) }, config: demoConfig(), quoteAsset: 'USDT', db, clock });
    const view = portfolio.get('acc-1');
    assert.equal(view.positions[0]?.markPrice, null);
    assert.equal(view.positions[0]?.priceStatus, 'unavailable');
    assert.equal(view.totals.equity, null);
    assert.equal(view.pricesComplete, false);
  });
});
