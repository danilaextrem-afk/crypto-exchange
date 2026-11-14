/**
 * Futures stop loss / take profit: validation, set / change / remove, the price-driven trigger (same checker as the
 * liquidation), ordering, partial close, idempotency, books after the closes, risk limits and migration 24.
 * Prices (see futures-service.test.ts): ask 60060.51 / bid 59940.00 at the start; LONG 10x liquidates at 54354.77,
 * SHORT 10x at 65634.3. After moveTo(source, b, a): bid = b × 0.999, ask = a × 1.001.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { silentLogger } from '../src/common/logger.ts';
import { migrate } from '../src/db/database.ts';
import { Database } from '../src/db/database.ts';
import { MIGRATIONS } from '../src/db/migrations.ts';
import { FuturesService } from '../src/futures/futures-service.ts';
import type { CloseInput, OpenInput, ProtectInput } from '../src/futures/futures-service.ts';
import { isStopLossHit, isTakeProfitHit, marginSharePercent, stopLossValid, takeProfitValid } from '../src/futures/futures-math.ts';
import type { PairDirectory } from '../src/demo-trading/demo-ledger.ts';
import { D } from './helpers.ts';
import { demoConfig, expectAppError, moveTo, setup } from './ledger-harness.ts';

type Triggered = { userId: string; positionId: string; reason: string };

function rig(overrides: Parameters<typeof setup>[0] = {}, extra: Record<string, unknown> = {}) {
  const base = setup(overrides);
  const directory: PairDirectory = { get: (s) => (s === 'BTCUSDT' ? base.source : undefined), defaultPair: base.source, symbols: () => ['BTCUSDT'] };
  let n = 0;
  const triggered: Triggered[] = [];
  const futures = new FuturesService({
    db: base.db, config: demoConfig(overrides), quoteAsset: 'USDT', pairs: directory, ledger: base.ledger, clock: base.clock, logger: silentLogger, idFactory: () => `p${++n}`,
    onTriggered: (userId: string, position: { positionId: string }, reason: string) => triggered.push({ userId, positionId: position.positionId, reason }),
    ...(base.accounting === undefined ? {} : { accounting: base.accounting }), ...extra,
  } as never);
  const free = (user = 'acc-1') => D(base.ledger.getAccount(user).balances.find((b) => b.asset === 'USDT')?.free ?? '0');
  const books = () => {
    const report = base.reconciliation?.run({ users: 'all' });
    assert.ok(report !== undefined);
    assert.equal(report.ok, true, JSON.stringify({ assets: report.assets.filter((a) => !a.ok), system: report.systemMismatches, examples: report.examples }));
    return report;
  };
  return { ...base, futures, free, books, triggered };
}

let keys = 0;
const open = (side: 'LONG' | 'SHORT', margin: string, extra: Partial<OpenInput> = {}, leverage = 10): OpenInput => ({ clientRequestId: `pr-open-${++keys}`, symbol: 'BTCUSDT', side, leverage, margin: D(margin), ...extra });
const protect = (positionId: string, p: { stopLoss?: string | null; takeProfit?: string | null }, key = `pr-key-${++keys}`): ProtectInput => ({
  clientRequestId: key,
  positionId,
  ...(p.stopLoss === undefined ? {} : { stopLoss: p.stopLoss === null ? null : D(p.stopLoss) }),
  ...(p.takeProfit === undefined ? {} : { takeProfit: p.takeProfit === null ? null : D(p.takeProfit) }),
});
const close = (positionId: string, quantity: string | null = null): CloseInput => ({ clientRequestId: `pr-close-${++keys}`, positionId, quantity: quantity === null ? null : D(quantity) });
const sl = (v: string) => ({ stopLoss: D(v) });
const tp = (v: string) => ({ takeProfit: D(v) });

describe('futures protection: math', () => {
  it('stop loss / take profit validity and hits per side', () => {
    assert.equal(stopLossValid('LONG', D('90'), D('100'), D('95')), true);
    assert.equal(stopLossValid('LONG', D('90'), D('100'), D('90')), false); // the liquidation comes first
    assert.equal(stopLossValid('LONG', D('90'), D('100'), D('100')), false);
    assert.equal(stopLossValid('SHORT', D('110'), D('100'), D('105')), true);
    assert.equal(stopLossValid('SHORT', D('110'), D('100'), D('110')), false);
    assert.equal(stopLossValid('SHORT', D('110'), D('100'), D('100')), false);
    assert.equal(takeProfitValid('LONG', D('100'), D('101')), true);
    assert.equal(takeProfitValid('LONG', D('100'), D('100')), false);
    assert.equal(takeProfitValid('SHORT', D('100'), D('99')), true);
    assert.equal(takeProfitValid('SHORT', D('100'), D('0')), false);
    assert.equal(isStopLossHit('LONG', D('95'), D('95')), true);
    assert.equal(isStopLossHit('LONG', D('95.01'), D('95')), false);
    assert.equal(isStopLossHit('SHORT', D('105'), D('105')), true);
    assert.equal(isTakeProfitHit('LONG', D('105'), D('105')), true);
    assert.equal(isTakeProfitHit('SHORT', D('95'), D('95')), true);
    assert.equal(isTakeProfitHit('SHORT', D('95.01'), D('95')), false);
    assert.equal(marginSharePercent(D('50'), D('200')).toString(), '25');
    assert.equal(marginSharePercent(D('1'), D('3')).toString(), '33.34');
    assert.equal(marginSharePercent(D('0'), D('0')).toString(), '0');
  });
});

describe('futures protection: opening and validation', () => {
  it('opens with a stop loss and take profit, shows them and the estimated result at each', () => {
    const { futures, books } = rig();
    const p = futures.open('acc-1', open('LONG', '1000', { ...sl('58000'), ...tp('62000') })).position;
    assert.deepEqual([p.stopLoss, p.takeProfit], ['58000', '62000']);
    assert.ok(D(p.stopLossPnl ?? '0').isNegative());
    assert.ok(D(p.takeProfitPnl ?? '0').isPositive());
    // (58000 − 60060.51) × 0.166498 = −343.0… then the close fee: the estimate is below the raw PnL
    assert.ok(D(p.stopLossPnl ?? '0').lt(D('-343')));
    const plain = futures.open('acc-1', open('LONG', '300')).position;
    assert.deepEqual([plain.stopLoss, plain.takeProfit, plain.stopLossPnl, plain.takeProfitPnl], [null, null, null, null]);
    books();
  });

  it('preview validates and estimates without booking anything', () => {
    const { futures, db } = rig();
    const v = futures.preview('acc-1', { symbol: 'BTCUSDT', side: 'SHORT', leverage: 10, margin: D('1000'), stopLoss: D('62000'), takeProfit: D('58000') });
    assert.deepEqual([v.stopLoss, v.takeProfit], ['62000', '58000']);
    assert.ok(D(v.stopLossPnl ?? '0').isNegative());
    assert.ok(D(v.takeProfitPnl ?? '0').isPositive());
    expectAppError(() => futures.preview('acc-1', { symbol: 'BTCUSDT', side: 'SHORT', leverage: 10, margin: D('1000'), stopLoss: D('58000') }), 'INVALID_STOP_LOSS');
    assert.equal(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM futures_positions')?.n, 0);
    const none = futures.preview('acc-1', { symbol: 'BTCUSDT', side: 'LONG', leverage: 10, margin: D('1000') });
    assert.deepEqual([none.stopLoss, none.stopLossPnl, none.takeProfitPnl], [null, null, null]);
  });

  it('rejects nonsensical stop loss / take profit relative to side, mark and liquidation price; nothing is booked', () => {
    const { futures, free, db, books } = rig();
    const before = free();
    const bad = (side: 'LONG' | 'SHORT', extra: Partial<OpenInput>, code: string) => expectAppError(() => futures.open('acc-1', open(side, '1000', extra)), code);
    // LONG: mark (bid) 59940, liquidation 54354.77
    bad('LONG', sl('59940'), 'INVALID_STOP_LOSS'); // at the mark: would fire at once
    bad('LONG', sl('61000'), 'INVALID_STOP_LOSS'); // above the mark
    bad('LONG', sl('54354.77'), 'INVALID_STOP_LOSS'); // exactly the liquidation price
    bad('LONG', sl('50000'), 'INVALID_STOP_LOSS'); // beyond the liquidation price
    bad('LONG', sl('0'), 'INVALID_STOP_LOSS');
    bad('LONG', sl('-5'), 'INVALID_STOP_LOSS');
    bad('LONG', sl('58000.001'), 'INVALID_STOP_LOSS'); // off the tick grid (0.01)
    bad('LONG', tp('59940'), 'INVALID_TAKE_PROFIT');
    bad('LONG', tp('59000'), 'INVALID_TAKE_PROFIT');
    bad('LONG', tp('62000.123'), 'INVALID_TAKE_PROFIT');
    // SHORT: mark (ask) 60060.51, liquidation 65634.3
    bad('SHORT', sl('60060.51'), 'INVALID_STOP_LOSS');
    bad('SHORT', sl('59000'), 'INVALID_STOP_LOSS');
    bad('SHORT', sl('65634.3'), 'INVALID_STOP_LOSS');
    bad('SHORT', sl('70000'), 'INVALID_STOP_LOSS');
    bad('SHORT', tp('61000'), 'INVALID_TAKE_PROFIT');
    bad('SHORT', tp('0'), 'INVALID_TAKE_PROFIT');
    assert.equal(free().toString(), before.toString());
    assert.equal(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM futures_positions')?.n, 0);
    assert.equal(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM futures_requests')?.n, 0);
    // The boundaries just inside are fine.
    futures.open('acc-1', open('LONG', '300', { ...sl('54354.78'), ...tp('59940.01') }));
    futures.open('acc-1', open('SHORT', '300', { ...sl('65634.29'), ...tp('60060.50') }));
    books();
  });
});

describe('futures protection: set / change / remove on an open position', () => {
  it('sets, changes, keeps and removes each level independently', () => {
    const { futures, books } = rig();
    const p = futures.open('acc-1', open('LONG', '1000')).position;
    const a = futures.protect('acc-1', protect(p.positionId, { stopLoss: '58000', takeProfit: '62000' })).position;
    assert.deepEqual([a.stopLoss, a.takeProfit, a.stopLossPnl === null, a.takeProfitPnl === null], ['58000', '62000', false, false]);
    const b = futures.protect('acc-1', protect(p.positionId, { stopLoss: '57000' })).position; // take profit untouched
    assert.deepEqual([b.stopLoss, b.takeProfit], ['57000', '62000']);
    const c = futures.protect('acc-1', protect(p.positionId, { takeProfit: null })).position; // remove take profit only
    assert.deepEqual([c.stopLoss, c.takeProfit, c.takeProfitPnl], ['57000', null, null]);
    const d = futures.protect('acc-1', protect(p.positionId, { stopLoss: null })).position;
    assert.deepEqual([d.stopLoss, d.takeProfit], [null, null]);
    books();
  });

  it('a refused value changes nothing; the other, valid value is not validated again', () => {
    const { futures } = rig();
    const p = futures.open('acc-1', open('LONG', '1000', sl('58000'))).position;
    expectAppError(() => futures.protect('acc-1', protect(p.positionId, { stopLoss: '50000' })), 'INVALID_STOP_LOSS');
    expectAppError(() => futures.protect('acc-1', protect(p.positionId, { takeProfit: '59000' })), 'INVALID_TAKE_PROFIT');
    expectAppError(() => futures.protect('acc-1', protect(p.positionId, { stopLoss: '57000', takeProfit: '59000' })), 'INVALID_TAKE_PROFIT');
    assert.equal(futures.get('acc-1', p.positionId)?.stopLoss, '58000');
  });

  it('is validated against the CURRENT price: after a fall a stop loss above it is refused', () => {
    const { futures, source } = rig();
    const p = futures.open('acc-1', open('LONG', '1000')).position;
    moveTo(source, '57000.00', '57000.50'); // bid 56943
    expectAppError(() => futures.protect('acc-1', protect(p.positionId, { stopLoss: '58000' })), 'INVALID_STOP_LOSS');
    assert.equal(futures.protect('acc-1', protect(p.positionId, { stopLoss: '56000' })).position.stopLoss, '56000');
  });

  it('removal works without a live quote; setting needs one (503)', () => {
    const { futures, source } = rig();
    const p = futures.open('acc-1', open('LONG', '1000', sl('58000'))).position;
    source.failure = { ok: false, reason: 'STALE', message: 'stale' };
    expectAppError(() => futures.protect('acc-1', protect(p.positionId, { takeProfit: '62000' })), 'MARKET_DATA_UNAVAILABLE');
    assert.equal(futures.protect('acc-1', protect(p.positionId, { stopLoss: null })).position.stopLoss, null);
    source.failure = null;
  });

  it('a closed position and another user\'s position are refused (409 / 404)', () => {
    const { futures } = rig();
    const p = futures.open('acc-1', open('LONG', '500')).position;
    expectAppError(() => futures.protect('acc-2', protect(p.positionId, { stopLoss: '58000' })), 'NOT_FOUND');
    expectAppError(() => futures.protect('acc-1', protect('fut_pos_missing', { stopLoss: '58000' })), 'NOT_FOUND');
    futures.close('acc-1', close(p.positionId));
    assert.equal(expectAppError(() => futures.protect('acc-1', protect(p.positionId, { stopLoss: '58000' })), 'INVALID_REQUEST').httpStatus, 409);
    assert.equal(futures.get('acc-2', p.positionId), null);
  });

  it('idempotency: the same key replays the first result, other parameters conflict', () => {
    const { futures, db } = rig();
    const p = futures.open('acc-1', open('LONG', '1000')).position;
    const first = futures.protect('acc-1', protect(p.positionId, { stopLoss: '58000' }, 'same-key-1'));
    futures.protect('acc-1', protect(p.positionId, { stopLoss: '57000' }));
    const again = futures.protect('acc-1', protect(p.positionId, { stopLoss: '58000' }, 'same-key-1'));
    assert.deepEqual([first.replayed, again.replayed, again.position.stopLoss], [false, true, '58000']);
    assert.equal(futures.get('acc-1', p.positionId)?.stopLoss, '57000'); // the replay changed nothing
    expectAppError(() => futures.protect('acc-1', protect(p.positionId, { stopLoss: '56000' }, 'same-key-1')), 'IDEMPOTENCY_CONFLICT');
    assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM futures_requests WHERE fingerprint LIKE 'protect|%'")?.n, 2);
    // Opening with levels is idempotent too, and different levels under one key conflict.
    const o = open('LONG', '300', sl('58000'));
    const o1 = futures.open('acc-1', o);
    assert.equal(futures.open('acc-1', o).replayed, true);
    assert.equal(futures.open('acc-1', o).position.positionId, o1.position.positionId);
    expectAppError(() => futures.open('acc-1', { ...o, stopLoss: D('57000') }), 'IDEMPOTENCY_CONFLICT');
  });
});

describe('futures protection: triggers', () => {
  it('a LONG stop loss closes at the trigger tick\'s bid: reason, ledger, books, hook, once', () => {
    const { futures, free, books, source, triggered } = rig();
    const p = futures.open('acc-1', open('LONG', '1000', { ...sl('58000'), ...tp('62000') })).position;
    const afterOpen = free();
    moveTo(source, '58500.00', '58500.50'); // bid 58441.5: above the stop
    assert.deepEqual(futures.checkTriggers(), { liquidated: 0, stopLoss: 0, takeProfit: 0 });
    moveTo(source, '57900.00', '57900.50'); // bid 57842.1 ≤ 58000
    assert.deepEqual(futures.checkTriggers(), { liquidated: 0, stopLoss: 1, takeProfit: 0 });
    const done = futures.get('acc-1', p.positionId);
    assert.deepEqual([done?.status, done?.closeReason, done?.closePrice, done?.margin, done?.stopLoss], ['CLOSED', 'STOP_LOSS', '57842.1', '0', '58000']);
    // pnl = (57842.1 − 60060.51) × 0.166498 floored; the close fee is charged on the close notional
    const expectedPnl = D('57842.1').sub(D(p.entryPrice)).mul(D(p.quantity)).roundToScale(8, 'floor');
    assert.equal(done?.realizedPnl, expectedPnl.toString());
    assert.ok(D(done?.fees ?? '0').gt(D(p.fees)));
    const expectedNet = D(p.margin).add(expectedPnl).sub(D(done?.fees ?? '0').sub(D(p.fees)));
    assert.equal(free().sub(afterOpen).toString(), expectedNet.toString());
    assert.deepEqual(futures.checkTriggers(), { liquidated: 0, stopLoss: 0, takeProfit: 0 });
    assert.deepEqual(triggered, [{ userId: 'acc-1', positionId: p.positionId, reason: 'STOP_LOSS' }]);
    books();
  });

  it('a LONG take profit and a SHORT stop loss / take profit', () => {
    const { futures, free, books, source, triggered } = rig();
    const l = futures.open('acc-1', open('LONG', '1000', tp('62000'))).position;
    const s1 = futures.open('acc-1', open('SHORT', '1000', sl('62000'))).position;
    const s2 = futures.open('acc-1', open('SHORT', '500', tp('58000'))).position;
    const afterOpen = free();
    moveTo(source, '62100.00', '62100.50'); // bid 62037.9 ≥ 62000 (LONG tp); ask 62162.6 ≥ 62000 (SHORT sl)
    assert.deepEqual(futures.checkTriggers(), { liquidated: 0, stopLoss: 1, takeProfit: 1 });
    assert.deepEqual([futures.get('acc-1', l.positionId)?.closeReason, futures.get('acc-1', l.positionId)?.closePrice], ['TAKE_PROFIT', '62037.9']);
    assert.deepEqual([futures.get('acc-1', s1.positionId)?.closeReason, futures.get('acc-1', s1.positionId)?.closePrice], ['STOP_LOSS', '62162.61']);
    assert.equal(futures.get('acc-1', s2.positionId)?.status, 'OPEN');
    assert.ok(D(futures.get('acc-1', l.positionId)?.realizedPnl ?? '0').isPositive());
    assert.ok(D(futures.get('acc-1', s1.positionId)?.realizedPnl ?? '0').isNegative());
    books();
    moveTo(source, '57900.00', '57900.50'); // ask 57957.9 ≤ 58000: SHORT take profit
    assert.deepEqual(futures.checkTriggers(), { liquidated: 0, stopLoss: 0, takeProfit: 1 });
    const t = futures.get('acc-1', s2.positionId);
    assert.deepEqual([t?.status, t?.closeReason], ['CLOSED', 'TAKE_PROFIT']);
    assert.ok(D(t?.realizedPnl ?? '0').isPositive());
    assert.ok(free().gt(afterOpen));
    assert.deepEqual(triggered.map((x) => x.reason), ['TAKE_PROFIT', 'STOP_LOSS', 'TAKE_PROFIT']);
    books();
  });

  it('the position is closed by the ordinary read path too (openPositions runs the checker)', () => {
    const { futures, source } = rig();
    const p = futures.open('acc-1', open('LONG', '1000', sl('58000'))).position;
    moveTo(source, '57000.00', '57000.50');
    assert.deepEqual(futures.openPositions('acc-1'), []);
    assert.equal(futures.get('acc-1', p.positionId)?.closeReason, 'STOP_LOSS');
  });

  it('ordering on one tick: liquidation first, then stop loss, then take profit', () => {
    const { futures, source, db, books } = rig();
    const nearLiq = futures.open('acc-1', open('LONG', '1000', sl('54400'))).position; // liquidation 54354.77
    const plain = futures.open('acc-1', open('LONG', '1000', sl('58000'))).position;
    moveTo(source, '54300.00', '54300.50'); // bid 54245.7: through BOTH the stop and the liquidation price
    assert.deepEqual(futures.checkTriggers(), { liquidated: 2, stopLoss: 0, takeProfit: 0 });
    assert.deepEqual([futures.get('acc-1', nearLiq.positionId)?.closeReason, futures.get('acc-1', plain.positionId)?.closeReason], ['LIQUIDATION', 'LIQUIDATION']);
    books();
    // A gap through the stop but above the liquidation price is a stop loss, not a liquidation.
    moveTo(source, '60000.00', '60000.50');
    const q = futures.open('acc-1', open('LONG', '1000', sl('58000'))).position;
    moveTo(source, '57000.00', '57000.50');
    assert.deepEqual(futures.checkTriggers(), { liquidated: 0, stopLoss: 1, takeProfit: 0 });
    // Stop loss and take profit both crossed (forced into the row): the stop loss wins.
    moveTo(source, '60000.00', '60000.50');
    const both = futures.open('acc-1', open('LONG', '1000', sl('58000'))).position;
    db.run("UPDATE futures_positions SET take_profit = '57000', take_wake = 57000 WHERE position_id = ?", both.positionId);
    moveTo(source, '57900.00', '57900.50'); // bid 57842.1: ≤ stop 58000 and ≥ take 57000
    assert.deepEqual(futures.checkTriggers(), { liquidated: 0, stopLoss: 1, takeProfit: 0 });
    assert.equal(futures.get('acc-1', both.positionId)?.closeReason, 'STOP_LOSS');
    assert.equal(futures.get('acc-1', q.positionId)?.closeReason, 'STOP_LOSS');
    books();
  });

  it('never on a stale quote and not while the liquidity guard distrusts the price; it fires once trusted again', () => {
    let blocked: string | null = 'price deviates';
    const { futures, source, books } = rig({}, { priceGuard: () => blocked });
    const p = futures.open('acc-1', open('LONG', '1000', sl('58000'))).position;
    moveTo(source, '57000.00', '57000.50');
    assert.equal(futures.checkTriggers().stopLoss, 0);
    blocked = null;
    source.failure = { ok: false, reason: 'STALE', message: 'stale' };
    assert.equal(futures.checkTriggers().stopLoss, 0);
    assert.equal(futures.get('acc-1', p.positionId)?.status, 'OPEN');
    source.failure = null;
    assert.equal(futures.checkTriggers().stopLoss, 1);
    books();
  });

  it('a removed level never fires; a changed one fires at the new price', () => {
    const { futures, source } = rig();
    const a = futures.open('acc-1', open('LONG', '500', sl('58000'))).position;
    const b = futures.open('acc-1', open('LONG', '500', sl('58000'))).position;
    futures.protect('acc-1', protect(a.positionId, { stopLoss: null }));
    futures.protect('acc-1', protect(b.positionId, { stopLoss: '56000' }));
    moveTo(source, '57500.00', '57500.50'); // bid 57442.5: below 58000, above 56000
    assert.deepEqual(futures.checkTriggers(), { liquidated: 0, stopLoss: 0, takeProfit: 0 });
    moveTo(source, '55900.00', '55900.50'); // bid 55844.1
    assert.deepEqual(futures.checkTriggers(), { liquidated: 0, stopLoss: 1, takeProfit: 0 });
    assert.equal(futures.get('acc-1', a.positionId)?.status, 'OPEN');
    assert.equal(futures.get('acc-1', b.positionId)?.closeReason, 'STOP_LOSS');
  });

  it('a partial close keeps the levels and the rest still triggers; a trigger closes what is left', () => {
    const { futures, source, books } = rig();
    const p = futures.open('acc-1', open('LONG', '1000', { ...sl('58000'), ...tp('62000') })).position;
    const part = futures.close('acc-1', close(p.positionId, '0.08'));
    assert.deepEqual([part.closeReason, part.position.status, part.position.stopLoss, part.position.takeProfit], [null, 'OPEN', '58000', '62000']);
    assert.ok(part.position.stopLossPnl !== null);
    moveTo(source, '57900.00', '57900.50');
    futures.checkTriggers();
    const done = futures.get('acc-1', p.positionId);
    assert.deepEqual([done?.status, done?.closeReason, done?.quantity], ['CLOSED', 'STOP_LOSS', '0']);
    books();
  });

  it('a user close keeps reason USER and the levels stay on the closed position for the history', () => {
    const { futures } = rig();
    const p = futures.open('acc-1', open('LONG', '500', { ...sl('58000'), ...tp('62000') })).position;
    const out = futures.close('acc-1', close(p.positionId));
    assert.deepEqual([out.closeReason, out.liquidated, out.position.stopLoss, out.position.stopLossPnl], ['USER', false, '58000', null]);
    assert.equal(futures.history('acc-1', { limit: 5, before: null }).items[0]?.takeProfit, '62000');
  });

  it('books balance after a mixed sequence of stop loss, take profit, liquidation and user closes; the portfolio equity is consistent', () => {
    const { futures, free, books, source, db } = rig({ initialQuoteBalance: D('50000') });
    const start = free('acc-1').add(free('acc-2'));
    futures.open('acc-1', open('LONG', '2000', { ...sl('58000'), ...tp('64000') }));
    futures.open('acc-1', open('SHORT', '2000', { ...sl('62000'), ...tp('56000') }));
    futures.open('acc-2', open('LONG', '3000', { ...sl('59000') }, 5));
    futures.open('acc-2', open('SHORT', '1000', {}, 20));
    books();
    moveTo(source, '57900.00', '57900.50');
    futures.checkTriggers();
    books();
    moveTo(source, '70000.00', '70000.50');
    futures.checkTriggers();
    books();
    assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM futures_positions WHERE status = 'OPEN'")?.n, 0);
    // Everything closed: whatever left the two accounts is the sum of the fees and the realized losses.
    const pnl = db.all<{ realized_pnl: string; fees: string }>('SELECT realized_pnl, fees FROM futures_positions').reduce((a, r) => a.add(D(r.realized_pnl)).sub(D(r.fees)), D('0'));
    assert.equal(free('acc-1').add(free('acc-2')).sub(start).toString(), pnl.toString());
  });
});

describe('futures protection: risk limits and configuration', () => {
  it('a per-pair maximum leverage below 20x is enforced; limits() reports it', () => {
    const { futures } = rig({ futuresMaxLeverageByPair: { BTCUSDT: 10 } });
    expectAppError(() => futures.open('acc-1', open('LONG', '300', {}, 11)), 'LEVERAGE_LIMIT_EXCEEDED');
    expectAppError(() => futures.preview('acc-1', { symbol: 'BTCUSDT', side: 'LONG', leverage: 20, margin: D('300') }), 'LEVERAGE_LIMIT_EXCEEDED');
    assert.equal(futures.open('acc-1', open('LONG', '300', {}, 10)).position.leverage, 10);
    assert.deepEqual([futures.limits().maxLeverageByPair, futures.limits().maxMarginSharePercent, futures.limits().maxOpenPositions], [{ BTCUSDT: 10 }, '90', 20]);
  });

  it('the total margin may not exceed the configured share of the equity (409)', () => {
    const { futures, books } = rig({ futuresMaxMarginSharePercent: D('50') });
    futures.open('acc-1', open('LONG', '4000', {}, 5));
    const err = expectAppError(() => futures.open('acc-1', open('LONG', '1500', {}, 5)), 'MARGIN_SHARE_LIMIT_EXCEEDED');
    assert.equal(err.httpStatus, 409);
    futures.open('acc-1', open('LONG', '900', {}, 5));
    books();
  });

  it('the number of open positions follows the configuration', () => {
    const { futures } = rig({ futuresMaxOpenPositions: 2 });
    futures.open('acc-1', open('LONG', '100', {}, 2));
    futures.open('acc-1', open('LONG', '100', {}, 2));
    expectAppError(() => futures.open('acc-1', open('LONG', '100', {}, 2)), 'LIMIT_REACHED');
  });
});

describe('futures protection: migration 24', () => {
  const V24 = MIGRATIONS.find((m) => m.version === 24);

  it('is numbered 24 (23 and 25 belong to parallel work) and is present exactly once', () => {
    assert.ok(V24 !== undefined);
    assert.equal(MIGRATIONS.filter((m) => m.version === 24).length, 1);
  });

  it('a version-23-equivalent database keeps every open / closed / liquidated row, the cursor order and the indexes', () => {
    assert.ok(V24 !== undefined);
    const db = new Database(':memory:');
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)');
    for (const m of MIGRATIONS.filter((x) => x.version < 24)) {
      db.exec(m.sql);
      db.run('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, 0)', m.version, m.name);
    }
    db.run("INSERT INTO users (id, email, display_name, password_hash, created_at, updated_at, password_changed_at) VALUES ('u1', 'u1@example.com', 'T', 'x', 0, 0, 0)");
    const insert = (id: string, status: string, reason: string | null, side = 'LONG') =>
      db.run(
        `INSERT INTO futures_positions (position_id, user_id, symbol, quote_asset, side, leverage, status, quantity, initial_quantity, entry_price, margin, initial_margin, liq_price, liq_wake,
           realized_pnl, fees, close_price, close_reason, opened_at, closed_at, updated_at)
         VALUES (?, 'u1', 'BTCUSDT', 'USDT', ?, 10, ?, '0.5', '1', '60000', '3000', '6000', '54000', 54000, '-12.5', '3.1', ?, ?, 100, ?, 200)`,
        id, side, status, reason === null ? null : '59000', reason, reason === null ? null : 300,
      );
    insert('fut_pos_open', 'OPEN', null);
    insert('fut_pos_closed', 'CLOSED', 'USER');
    insert('fut_pos_liq', 'LIQUIDATED', 'LIQUIDATION', 'SHORT');
    db.run("INSERT INTO futures_requests (user_id, client_request_id, fingerprint, response, created_at) VALUES ('u1', 'key-12345678', 'fp', '{}', 1)");
    const before = db.all<Record<string, unknown>>('SELECT * FROM futures_positions ORDER BY seq');
    assert.equal(before.length, 3);

    // Migrations numbered above 24 (other work) may follow; 24 must be the first one applied from this state.
    assert.equal(migrate(db).applied[0], 24);

    // (a different statement text: prepared statements are cached per text and would keep the old column list)
    const after = db.all<Record<string, unknown>>('SELECT * FROM futures_positions ORDER BY seq ASC');
    assert.equal(after.length, 3);
    for (const [i, row] of before.entries()) {
      for (const [column, value] of Object.entries(row)) assert.equal(after[i]?.[column], value, `${String(row.position_id)}.${column}`);
      assert.deepEqual([after[i]?.stop_loss, after[i]?.take_profit, after[i]?.stop_wake, after[i]?.take_wake], [null, null, null, null]);
    }
    assert.equal(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM futures_requests')?.n, 1);
    const indexes = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'futures_positions' AND name LIKE 'futures_positions_%'").map((r) => r.name).sort();
    assert.deepEqual(indexes, ['futures_positions_history', 'futures_positions_stop', 'futures_positions_take', 'futures_positions_user_status', 'futures_positions_wake']);
    assert.equal(db.all("SELECT name FROM sqlite_master WHERE name = 'futures_positions_old'").length, 0);

    // New reasons are accepted, unknown ones refused, new rows continue after the old sequence.
    db.run("UPDATE futures_positions SET status = 'CLOSED', close_reason = 'STOP_LOSS' WHERE position_id = 'fut_pos_open'");
    db.run("UPDATE futures_positions SET close_reason = 'TAKE_PROFIT' WHERE position_id = 'fut_pos_closed'");
    assert.throws(() => db.run("UPDATE futures_positions SET close_reason = 'BOGUS' WHERE position_id = 'fut_pos_liq'"));
    insert('fut_pos_new', 'OPEN', null);
    assert.ok(Number(db.get<{ seq: number }>("SELECT seq FROM futures_positions WHERE position_id = 'fut_pos_new'")?.seq) > Number(before[2]?.seq));
    // The wake indexes are usable by the checker's queries (INDEXED BY fails otherwise).
    db.all("SELECT position_id FROM futures_positions INDEXED BY futures_positions_stop WHERE status = 'OPEN' AND symbol = 'BTCUSDT' AND side = 'LONG' AND stop_wake IS NOT NULL AND stop_wake >= 1");
    db.all("SELECT position_id FROM futures_positions INDEXED BY futures_positions_take WHERE status = 'OPEN' AND symbol = 'BTCUSDT' AND side = 'SHORT' AND take_wake IS NOT NULL AND take_wake >= 1");
    assert.deepEqual(migrate(db).applied, []);
    db.close();
  });
});
