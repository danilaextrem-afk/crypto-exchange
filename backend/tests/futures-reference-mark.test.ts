import { reviewOfflineCrossMargin } from "../src/exchange/futures-cross-review.ts";
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { ManualClock } from '../src/common/clock.ts';
import { openDatabase } from '../src/db/database.ts';
import { reviewOfflineFuturesLiquidation } from '../src/exchange/futures-liquidation-review.ts';
import { readOfflineFuturesReferenceMark } from '../src/exchange/futures-reference-mark.ts';
import { SandboxFuturesReductions } from '../src/exchange/futures-reduction.ts';
import { SandboxFuturesScheduler } from '../src/exchange/futures-scheduler.ts';
import { SandboxFuturesSettlement } from '../src/exchange/futures-settlement.ts';
import { SpotCommandQueue } from '../src/exchange/spot-command-queue.ts';
import { SpotLedger } from '../src/exchange/spot-ledger.ts';
import { SpotSettlement } from '../src/exchange/spot-settlement.ts';

function scenario(t: TestContext) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  let time = 9_999;
  const futures = new SandboxFuturesSettlement(db, {
    symbol: 'BTCUSDT-PERP', tickSize: '0.01', lotSize: '1', minPrice: '1',
    maxPrice: '1000', leverage: 5, feePercent: '0.05', quoteScale: 2,
  });
  futures.issueSandbox('futures-seller-credit', 'seller', '1000');
  futures.issueSandbox('futures-buyer-credit', 'buyer', '1000');
  const terms = { kind: 'place', limitPrice: '100', quantity: '1' } as const;
  const ask = futures.enqueue('seller', 'futures-sell', { ...terms, side: 'SELL' });
  assert.equal(futures.processNext(), ask.sequence);
  const bid = futures.enqueue('buyer', 'futures-buy', { ...terms, side: 'BUY' });
  assert.equal(futures.processNext(), bid.sequence);
  const ledger = new SpotLedger(db);
  ledger.issueSandbox('mark-seller-credit', 'seller', 'BTC', '30');
  ledger.issueSandbox('mark-buyer-credit', 'buyer', 'USDT', '30000');
  const queue = new SpotCommandQueue(db, () => time);
  const settlement = new SpotSettlement(db, {
    symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', tickSize: '0.01', quantityStep: '1', minNotional: '1',
  }, () => time);
  const trade = (price: string) => {
    time += 1;
    const terms = { kind: 'place', symbol: 'BTCUSDT', limitPrice: price, quantity: '1' } as const;
    const offer = queue.enqueue('seller', 'sell-' + time, { ...terms, side: 'SELL', tif: 'GTC' });
    assert.equal(settlement.processNext(), offer.sequence);
    const take = queue.enqueue('buyer', 'buy-' + time, { ...terms, side: 'BUY', tif: 'IOC' });
    assert.equal(settlement.processNext(), take.sequence);
  };
  const markAt = (price: string) => {
    // Let old observations expire before establishing a distinct committed sample.
    time += 60_000;
    for (let index = 0; index < 3; index++) trade(price);
    return time;
  };
  return { db, futures, trade, markAt, now: () => time };
}

test('fresh committed Spot executions drive read-only liquidation assessment of matched futures lots', t => {
  const { db, futures, trade, now } = scenario(t);
  trade('79.99');
  assert.deepEqual(readOfflineFuturesReferenceMark(db, now()), {
    state: 'UNAVAILABLE', reason: 'INSUFFICIENT_SPOT_TRADES',
  });
  trade('80');
  trade('900');
  const time = now();

  db.exec('PRAGMA query_only = ON');
  const mark = readOfflineFuturesReferenceMark(db, time);
  assert.equal(mark.state, 'AVAILABLE');
  if (mark.state === 'AVAILABLE') {
    assert.equal(mark.price, '80');
    assert.equal(mark.spotSymbol, 'BTCUSDT');
    assert.equal(mark.tradeSequences.length, 3);
    assert.equal(mark.asOf, time);
  }
  assert.deepEqual(reviewOfflineFuturesLiquidation(db, 'buyer', time), {
    state: 'AVAILABLE', mark, positions: [{
      fillId: '1', side: 'LONG', quantity: '1', equity: '0',
      maintenanceMargin: '0.5', belowMaintenance: true, shortfall: '0',
    }],
  });
  assert.deepEqual(reviewOfflineFuturesLiquidation(db, 'seller', time), {
    state: 'AVAILABLE', mark, positions: [{
      fillId: '1', side: 'SHORT', quantity: '1', equity: '40',
      maintenanceMargin: '0.5', belowMaintenance: false, shortfall: '0',
    }],
  });
  assert.deepEqual(readOfflineFuturesReferenceMark(db, time - 1), {
    state: 'UNAVAILABLE', reason: 'INVALID_EVIDENCE',
  });
  assert.deepEqual(reviewOfflineFuturesLiquidation(db, 'buyer', time + 60_000), {
    state: 'UNAVAILABLE', reason: 'INSUFFICIENT_SPOT_TRADES',
  });
  db.exec('PRAGMA query_only = OFF');
  assert.equal(futures.balance('buyer').positionLocked, '20');
  db.run("UPDATE exchange_spot_outbox SET payload = json_set(payload, '$.price', '81') WHERE payload ->> '$.kind' = 'trade'");
  assert.deepEqual(readOfflineFuturesReferenceMark(db, time), { state: 'UNAVAILABLE', reason: 'INVALID_EVIDENCE' });
});

test('the offline timer settles the current funding slot once, resumes protection and refuses clock rollback', t => {
  const { db, futures, markAt, now } = scenario(t);
  const clock = new ManualClock(markAt('100'));
  let open = true;
  const halt = () => ({ isOpen: () => open });
  const plan = { intervalMs: 1000, ratePercent: '0.1' };
  const scheduler = new SandboxFuturesScheduler(db, halt, clock, plan);
  const close = new SandboxFuturesReductions(db, halt);
  const terms = { fillId: '1', stopLoss: '91', takeProfit: null };
  close.proposeProtection('buyer', 'timer-bracket', terms, now());
  close.acceptProtection('seller', 'timer-bracket', terms, now());
  const cycles: unknown[] = [];
  scheduler.start(100, cycle => cycles.push(cycle), error => { throw error; });
  clock.advance(200);
  scheduler.stop();
  assert.deepEqual(cycles, [
    { state: 'CHECKED', funding: 'SETTLED', inspected: 2, exits: 0, unavailableMarks: 0, deficits: [] },
    { state: 'CHECKED', funding: 'ALREADY_SETTLED', inspected: 2, exits: 0, unavailableMarks: 0, deficits: [] },
  ]);
  assert.equal(clock.pendingTimers(), 0);
  assert.throws(() => new SandboxFuturesScheduler(db, halt, clock, { ...plan, ratePercent: '0.2' }), /schedule differs/);
  const rolledBack = new SandboxFuturesScheduler(db, halt, new ManualClock(1), plan);
  assert.deepEqual(rolledBack.tick(), { state: 'PAUSED', reason: 'CLOCK_REGRESSION' });
  const next = new SandboxFuturesScheduler(db, halt, new ManualClock(markAt('90')), plan);
  open = false;
  assert.deepEqual(next.tick(), { state: 'PAUSED', reason: 'HALTED' });
  assert.equal(futures.balance('buyer').positionLocked, '20');
  open = true;
  assert.deepEqual(next.tick(), { state: 'CHECKED', funding: 'SETTLED', inspected: 2, exits: 1, unavailableMarks: 0, deficits: [] });
  assert.deepEqual(db.all<{ epoch_id: string }>('SELECT epoch_id FROM exchange_futures_funding_epochs ORDER BY epoch_id').map(row => row.epoch_id),
    ['@schedule:130000', '@schedule:70000']);
  assert.equal(db.get(`SELECT COUNT(*) AS n FROM exchange_futures_funding_epochs
    WHERE scheduled_observed_at >= 70000 AND json_array_length(scheduled_trade_sequences) = 3`)?.n, 2);
  assert.equal(db.get('SELECT trigger FROM exchange_futures_risk_exits')?.trigger, 'STOP_LOSS');
  assert.deepEqual(futures.reconcile(), []);
});

test('insurance transfers existing synthetic funds once and only within the configured cap', t => {
  const { db, futures, markAt } = scenario(t);
  const halt = () => ({ isOpen: () => true });
  const reductions = new SandboxFuturesReductions(db, halt, '1');
  assert.deepEqual(reductions.liquidate('buyer', '1', markAt('79')), { state: 'DEFERRED', reason: 'DEFICIT' });
  futures.issueSandbox('donor-seed', 'donor', '5');
  reductions.contributeInsurance('donor', 'pool', '2');
  reductions.contributeInsurance('donor', 'pool', '2.00');
  assert.throws(() => reductions.contributeInsurance('donor', 'pool', '1'), /conflict/);
  assert.deepEqual(reductions.liquidate('buyer', '1', markAt('78')), { state: 'DEFERRED', reason: 'DEFICIT' });
  assert.equal(futures.balance('donor').available, '3');
  const time = markAt('79');
  const settled = reductions.liquidate('buyer', '1', time);
  assert.deepEqual(settled, { state: 'SETTLED', trigger: 'LIQUIDATION', closePrice: '79', insurancePaid: '1', replayed: false,
    receipt: { releasedMarginPerSide: '20', longPnl: '-21', remainingQuantity: '0', remainingMarginPerSide: '0' } });
  assert.deepEqual(reductions.liquidate('seller', '1', time), { ...settled, replayed: true });
  assert.equal(futures.balance('seller').available, '1020.95');
  assert.equal(futures.balance('@insurance').available, '1');
  assert.deepEqual(futures.reconcile(), []);
  db.run("UPDATE exchange_futures_risk_exits SET insurance_paid = '2'");
  assert.deepEqual(futures.reconcile(), ['Futures insurance receipts differ from the journal']);
});

test('bounded risk scans resume the same pass after restart while new lots arrive', t => {
  const { db, futures, markAt } = scenario(t);
  const addPair = (index: number) => {
    const terms = { kind: 'place', limitPrice: '100', quantity: '1' } as const;
    futures.enqueue('seller', 'more-ask:' + index, { ...terms, side: 'SELL' });
    futures.processNext();
    futures.enqueue('buyer', 'more-bid:' + index, { ...terms, side: 'BUY' });
    futures.processNext();
  };
  for (let index = 0; index < 17; index++) addPair(index);
  const clock = new ManualClock(markAt('100'));
  const halt = () => ({ isOpen: () => true });
  const plan = { intervalMs: 1000, ratePercent: '0' };
  assert.deepEqual(new SandboxFuturesScheduler(db, halt, clock, plan).tick(),
    { state: 'CHECKED', funding: 'SETTLED', inspected: 16, exits: 0, unavailableMarks: 0, deficits: [] });
  addPair(17);
  assert.deepEqual(new SandboxFuturesScheduler(db, halt, clock, plan).tick(),
    { state: 'CHECKED', funding: 'ALREADY_SETTLED', inspected: 2, exits: 0, unavailableMarks: 0, deficits: [] });
  assert.deepEqual(futures.reconcile(), []);
});

test('liquidation defers across a deficit and on a halt, then conserves funds and records fresh evidence', t => {
  const { db, futures, markAt, now } = scenario(t);
  let open = true;
  const close = new SandboxFuturesReductions(db, () => ({ isOpen: () => open }));
  assert.deepEqual(close.liquidate('buyer', '1', now()), { state: 'UNAVAILABLE', reason: 'INSUFFICIENT_SPOT_TRADES' });
  assert.deepEqual(close.liquidate('buyer', '1', markAt('79.99')), { state: 'DEFERRED', reason: 'DEFICIT' });
  assert.equal(futures.balance('buyer').positionLocked, '20');
  assert.equal(db.get('SELECT * FROM exchange_futures_risk_exits'), undefined);
  open = false;
  assert.deepEqual(close.liquidate('buyer', '1', markAt('80')), { state: 'DEFERRED', reason: 'HALTED' });
  open = true;
  const result = close.liquidate('buyer', '1', now());
  assert.deepEqual(result, { state: 'SETTLED', trigger: 'LIQUIDATION', closePrice: '80', replayed: false,
    receipt: { releasedMarginPerSide: '20', longPnl: '-20', remainingQuantity: '0', remainingMarginPerSide: '0' } });
  assert.deepEqual(close.liquidate('seller', '1', now() + 60_000), { ...result, replayed: true });
  assert.deepEqual(futures.reconcile(), []);
  assert.equal(futures.balance('buyer').available, '979.95');
  assert.equal(futures.balance('seller').available, '1019.95');
  assert.equal(db.get('SELECT observed_at, json_array_length(trade_sequences) AS observations FROM exchange_futures_risk_exits')?.observations, 3);
});

for (const [price, trigger, pnl] of [['90', 'STOP_LOSS', '-10'], ['110', 'TAKE_PROFIT', '10']] as const) {
  test(`paired consent triggers ${trigger} exactly once at the committed mark`, t => {
    const { db, futures, markAt, now } = scenario(t);
    const close = new SandboxFuturesReductions(db);
    const terms = { fillId: '1', stopLoss: '91', takeProfit: '109' };
    markAt('100');
    close.proposeProtection('buyer', 'bracket', terms, now());
    assert.deepEqual(close.executeProtection('bracket', now()), { state: 'DEFERRED', reason: 'NOT_AUTHORIZED' });
    assert.throws(() => close.acceptProtection('buyer', 'bracket', terms, now()), /opposing wallet/);
    assert.throws(() => close.acceptProtection('seller', 'bracket', { ...terms, stopLoss: '92' }, now()), /terms conflict/);
    close.acceptProtection('seller', 'bracket', terms, now());
    assert.deepEqual(close.executeProtection('bracket', now()), { state: 'DEFERRED', reason: 'NO_TRIGGER' });
    const result = close.executeProtection('bracket', markAt(price));
    assert.deepEqual(result, { state: 'SETTLED', trigger, closePrice: price, replayed: false,
      receipt: { releasedMarginPerSide: '20', longPnl: pnl, remainingQuantity: '0', remainingMarginPerSide: '0' } });
    assert.deepEqual(close.executeProtection('bracket', now() + 60_000), { ...result, replayed: true });
    assert.deepEqual(futures.reconcile(), []);
  });
}

test('pooled stress excludes order collateral and counts realized transfers once', t => {
  const { db, markAt, futures } = scenario(t);
  const time = markAt('79');
  const review = reviewOfflineCrossMargin(db, 'buyer', time);
  assert.equal(review.state, 'AVAILABLE');
  if (review.state !== 'AVAILABLE') return;
  assert.equal(review.equity, '978.95');
  assert.equal(review.unrealizedPnl, '-21');
  assert.equal(review.belowMaintenance, false);
  assert.deepEqual(review.isolatedBreaches, ['1']);
  const close = new SandboxFuturesReductions(db);
  const terms = { fillId: '1', quantity: '1', closePrice: '90' };
  close.propose('buyer', 'close', terms);
  close.accept('seller', 'close', terms);
  futures.enqueue('buyer', 'reserve', { kind: 'place', side: 'BUY', quantity: '1', limitPrice: '50' });
  futures.processNext();
  const balances = new Map(['buyer', 'seller'].map(wallet => [wallet, futures.balance(wallet).available]));
  assert.notEqual(futures.balance('buyer').orderLocked, '0');
  db.exec('PRAGMA query_only = ON');
  for (const wallet of ['buyer', 'seller']) {
    const result = reviewOfflineCrossMargin(db, wallet, time);
    assert.equal(result.state, 'AVAILABLE');
    if (result.state !== 'AVAILABLE') return;
    assert.equal(result.grossRealizedPnl, wallet === 'buyer' ? '-10' : '10');
    assert.equal(result.unrealizedPnl, '0');
    assert.equal(result.equity, balances.get(wallet));
    assert.equal(result.netQuantity, '0');
  }
  assert.equal(reviewOfflineCrossMargin(db, 'buyer', time + 60_000).state, 'UNAVAILABLE');
});
