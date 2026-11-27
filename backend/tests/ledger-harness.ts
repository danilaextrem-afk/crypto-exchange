/**
 * Shared harness of the Phase 11 ledger tests: a real DemoLedger on in-memory SQLite and a pair whose
 * order book the test moves. VeltriX prices: ask = raw ask × 1.001 (ceil to tick), bid = raw bid × 0.999.
 */
import { ReconciliationService } from '../src/accounting/reconciliation.ts';
import { SystemLedger } from '../src/accounting/system-ledger.ts';
import assert from 'node:assert/strict';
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

export function demoConfig(overrides: Partial<DemoConfig> = {}): DemoConfig {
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
export class StubPair implements PairExecution {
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

export function addUser(db: Database, id: string): void {
  db.run("INSERT INTO users (id, email, display_name, password_hash, created_at, updated_at, password_changed_at) VALUES (?, ?, 'T', 'x', 0, 0, 0)", id, `${id}@example.com`);
}

export function setup(overrides: Partial<DemoConfig> = {}, dbPath = ':memory:', withAccounting = true) {
  const clock = new ManualClock();
  const db = openDatabase(dbPath);
  for (const id of ['acc-1', 'acc-2']) addUser(db, id);
  const pair = new StubPair(clock);
  const directory: PairDirectory = { get: (symbol) => (symbol === 'BTCUSDT' ? pair : undefined), defaultPair: pair, symbols: () => ['BTCUSDT'] };
  let n = 0;
  // Phase 12: every ledger test also writes the system side, and assertInvariants checks that the books balance.
  const accounting = withAccounting ? new SystemLedger({ db, clock, logger: silentLogger }) : undefined;
  const ledger = new DemoLedger({ db, config: demoConfig(overrides), quoteAsset: 'USDT', pairs: directory, clock, logger: silentLogger, idFactory: () => String(++n), ...(accounting === undefined ? {} : { accounting }) });
  const reconciliation = accounting === undefined ? undefined : new ReconciliationService({ db, system: accounting, clock, logger: silentLogger });
  if (reconciliation !== undefined) books.set(db, reconciliation);
  return { ledger, source: pair, clock, db, accounting, reconciliation };
}

/** The reconciliation of each test database (see assertInvariants). */
const books = new WeakMap<Database, ReconciliationService>();


export function expectAppError(fn: () => unknown, code: string): AppError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof AppError, 'expected AppError');
    assert.equal(error.code, code);
    return error;
  }
  assert.fail(`expected ${code}`);
}

export function locked(ledger: DemoLedger, account = 'acc-1'): Record<string, string> {
  return Object.fromEntries(ledger.getAccount(account).balances.map((b) => [b.asset, b.locked]));
}

/** The ledger sums to the FREE balance, and locked equals what open orders reserve. */
export function assertInvariants(ledger: DemoLedger, db: Database, account = 'acc-1'): void {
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
  // Phase 12: and the books as a whole — users + system accounts = 0, RESERVED = reservations.
  const report = books.get(db)?.run({ users: 'all' });
  if (report !== undefined) assert.equal(report.ok, true, `the books do not balance: ${JSON.stringify({ assets: report.assets.filter((a) => !a.ok), system: report.systemMismatches, examples: report.examples })}`);
}


export function market(clientOrderId: string, side: 'BUY' | 'SELL', quantity: string): PlaceOrderInput {
  return { clientOrderId, symbol: null, side, quantity: D(quantity), maxSlippagePercent: null, type: 'MARKET' };
}

export function limitOrder(clientOrderId: string, side: 'BUY' | 'SELL', quantity: string, price: string): PlaceOrderInput {
  return { clientOrderId, symbol: null, side, quantity: D(quantity), maxSlippagePercent: null, type: 'LIMIT', limitPrice: D(price) };
}

/** Moves the whole raw book so that the best bid / ask are these raw prices. */
export function moveTo(source: { bids: Level[]; asks: Level[] }, bid: string, ask: string): void {
  source.bids = levels([[bid, '1'], [D(bid).sub(D('0.5')).toString(), '2']]);
  source.asks = levels([[ask, '1'], [D(ask).add(D('0.5')).toString(), '2']]);
}
