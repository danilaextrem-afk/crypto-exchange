/**
 * Futures simulator on a real DemoLedger / SQLite with a pair the test controls (ask 60060.51, bid 59940.00
 * at the start: raw 60000.5 / 60000 ± 0.1 % spread). Every test ends with the books balancing.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PortfolioService } from '../src/portfolio/portfolio-service.ts';
import { silentLogger } from '../src/common/logger.ts';
import { FuturesService, MAX_OPEN_POSITIONS } from '../src/futures/futures-service.ts';
import type { CloseInput, OpenInput } from '../src/futures/futures-service.ts';
import type { PairDirectory } from '../src/demo-trading/demo-ledger.ts';
import { D } from './helpers.ts';
import { demoConfig, expectAppError, moveTo, setup } from './ledger-harness.ts';

function rig(overrides: Parameters<typeof setup>[0] = {}, extra: Record<string, unknown> = {}) {
  const base = setup(overrides);
  const directory: PairDirectory = { get: (s) => (s === 'BTCUSDT' ? base.source : undefined), defaultPair: base.source, symbols: () => ['BTCUSDT'] };
  let n = 0;
  const futures = new FuturesService({ db: base.db, config: demoConfig(overrides), quoteAsset: 'USDT', pairs: directory, ledger: base.ledger, clock: base.clock, logger: silentLogger, idFactory: () => `f${++n}`, ...(base.accounting === undefined ? {} : { accounting: base.accounting }), ...extra });
  const portfolio = new PortfolioService({ ledger: base.ledger, marks: { quoteFor: () => undefined }, config: demoConfig(overrides), quoteAsset: 'USDT', db: base.db, clock: base.clock, futures } as never);
  const free = (user = 'acc-1') => D(base.ledger.getAccount(user).balances.find((b) => b.asset === 'USDT')?.free ?? '0');
  const books = () => {
    const report = base.reconciliation?.run({ users: 'all' });
    assert.ok(report !== undefined);
    assert.equal(report.ok, true, JSON.stringify({ assets: report.assets.filter((a) => !a.ok), system: report.systemMismatches, examples: report.examples }));
    return report;
  };
  return { ...base, futures, free, books, portfolio };
}

let keys = 0;
const open = (side: 'LONG' | 'SHORT', margin: string, leverage = 10, extra: Partial<OpenInput> = {}): OpenInput => ({ clientRequestId: `open-key-${++keys}`, symbol: 'BTCUSDT', side, leverage, margin: D(margin), ...extra });
const close = (positionId: string, quantity: string | null = null, key = `close-key-${++keys}`): CloseInput => ({ clientRequestId: key, positionId, quantity: quantity === null ? null : D(quantity) });

describe('futures service: opening', () => {
  it('opens a LONG at the VeltriX ask: margin, fee, liquidation price, balance, books', () => {
    const { futures, free, books } = rig();
    const out = futures.open('acc-1', open('LONG', '1000'));
    const p = out.position;
    assert.deepEqual([p.side, p.leverage, p.status, p.entryPrice, p.quantity, p.margin, p.liquidationPrice, p.fees], ['LONG', 10, 'OPEN', '60060.51', '0.166498', '999.9954794', '54354.77', '9.9999548']);
    assert.equal(out.fee, '9.9999548');
    assert.equal(free().toString(), D('10000').sub(D('999.9954794')).sub(D('9.9999548')).toString());
    assert.equal(out.available, free().toString());
    // Right after the opening the position is worth less by the spread: it would close at the bid.
    assert.deepEqual([p.markPrice, p.risk], ['59940', 'LOW']);
    assert.ok(D(p.unrealizedPnl ?? '0').isNegative());
    const r = books();
    assert.equal(r.assets.find((a) => a.asset === 'USDT')?.system.RESERVED, '999.9954794');
  });

  it('opens a SHORT at the VeltriX bid; its liquidation price is above the entry', () => {
    const { futures, books } = rig();
    const p = futures.open('acc-1', open('SHORT', '500', 5)).position;
    assert.deepEqual([p.side, p.entryPrice, p.markPrice], ['SHORT', '59940', '60060.51']);
    assert.ok(D(p.liquidationPrice).gt(D(p.entryPrice)));
    books();
  });

  it('validates leverage, margin, size and the symbol; nothing is booked on a refusal', () => {
    const { futures, free, books } = rig();
    for (const lev of [0, 21, 2.5]) assert.equal(expectAppError(() => futures.open('acc-1', open('LONG', '100', lev)), 'INVALID_REQUEST').httpStatus, 400);
    expectAppError(() => futures.open('acc-1', open('LONG', '0')), 'INVALID_REQUEST');
    expectAppError(() => futures.open('acc-1', open('LONG', '-5')), 'INVALID_REQUEST');
    expectAppError(() => futures.open('acc-1', open('LONG', '0.01', 1)), 'INVALID_QUANTITY');
    expectAppError(() => futures.open('acc-1', open('LONG', '4', 1)), 'INVALID_REQUEST'); // below the minimum notional
    expectAppError(() => futures.open('acc-1', open('LONG', '9000', 20)), 'INVALID_REQUEST'); // notional 180000 > 100000
    expectAppError(() => futures.open('acc-1', open('LONG', '100', 10, { symbol: 'DOGEUSDT' })), 'UNKNOWN_SYMBOL');
    assert.equal(free().toString(), '10000');
    assert.equal(futures.openPositions('acc-1').length, 0);
    books();
  });

  it('refuses when the free balance does not cover margin and fee; the balance never goes negative', () => {
    const { futures, free, books } = rig({ futuresMaxMarginSharePercent: D('100') }); // the margin-share cap is tested on its own below
    const err = expectAppError(() => futures.open('acc-1', open('LONG', '10000', 5)), 'INSUFFICIENT_FUNDS');
    assert.equal(err.httpStatus, 409);
    // 9990 margin + its fee does not fit either: margin alone fits, margin + fee does not.
    futures.open('acc-1', open('LONG', '9985', 1));
    assert.ok(!free().isNegative());
    expectAppError(() => futures.open('acc-1', open('LONG', '100', 1)), 'INSUFFICIENT_FUNDS');
    books();
  });

  it('a stale or missing quote rejects opening and closing (503), never a cached price', () => {
    const { futures, source, free, books } = rig();
    const p = futures.open('acc-1', open('LONG', '500')).position;
    source.failure = { ok: false, reason: 'STALE', message: 'Market data is stale' };
    const before = free().toString();
    assert.equal(expectAppError(() => futures.open('acc-1', open('LONG', '100')), 'MARKET_DATA_UNAVAILABLE').httpStatus, 503);
    expectAppError(() => futures.close('acc-1', close(p.positionId)), 'MARKET_DATA_UNAVAILABLE');
    assert.equal(free().toString(), before);
    // Reading works without a price: the live values are null, not stale numbers.
    const [shown] = futures.openPositions('acc-1');
    assert.deepEqual([shown?.markPrice, shown?.unrealizedPnl, shown?.risk], [null, null, null]);
    expectAppError(() => futures.preview('acc-1', { symbol: null, side: 'LONG', leverage: 3, margin: D('100') }), 'MARKET_DATA_UNAVAILABLE');
    source.failure = null;
    books();
  });

  it('limits the number of open positions', () => {
    const { futures } = rig({ initialQuoteBalance: D('100000') });
    for (let i = 0; i < MAX_OPEN_POSITIONS; i += 1) futures.open('acc-1', open('LONG', '20', 2));
    assert.equal(expectAppError(() => futures.open('acc-1', open('LONG', '20', 2)), 'LIMIT_REACHED').httpStatus, 409);
  });

  it('preview equals what opening then does', () => {
    const { futures } = rig();
    const pv = futures.preview('acc-1', { symbol: null, side: 'SHORT', leverage: 7, margin: D('800') });
    const out = futures.open('acc-1', open('SHORT', '800', 7));
    assert.deepEqual([pv.entryPrice, pv.quantity, pv.initialMargin, pv.fee, pv.liquidationPrice, pv.enoughFunds], [out.position.entryPrice, out.position.quantity, out.position.initialMargin, out.fee, out.position.liquidationPrice, true]);
    assert.equal(pv.required, D(pv.initialMargin).add(D(pv.fee)).toString());
  });
});

describe('futures service: idempotency', () => {
  it('replays the first result for the same key, charges once', () => {
    const { futures, free, books } = rig();
    const input = open('LONG', '700', 4);
    const first = futures.open('acc-1', input);
    const after = free().toString();
    const second = futures.open('acc-1', input);
    assert.deepEqual([first.replayed, second.replayed, second.position.positionId], [false, true, first.position.positionId]);
    assert.equal(free().toString(), after);
    assert.equal(futures.openPositions('acc-1').length, 1);
    // Same key, other parameters: conflict, nothing happens.
    assert.equal(expectAppError(() => futures.open('acc-1', { ...input, leverage: 5 }), 'IDEMPOTENCY_CONFLICT').httpStatus, 409);
    // A replayed close returns the first result and does not close anything twice.
    const closeInput = close(first.position.positionId, null, 'close-once-1');
    const c1 = futures.close('acc-1', closeInput);
    const afterClose = free().toString();
    const c2 = futures.close('acc-1', closeInput);
    assert.deepEqual([c1.replayed, c2.replayed, c2.net, c2.pnl], [false, true, c1.net, c1.pnl]);
    assert.equal(free().toString(), afterClose);
    books();
  });

  it('the same key of another user is independent', () => {
    const { futures } = rig();
    const input = open('LONG', '300', 2);
    const a = futures.open('acc-1', input);
    const b = futures.open('acc-2', input);
    assert.equal(b.replayed, false);
    assert.notEqual(a.position.positionId, b.position.positionId);
  });
});

describe('futures service: closing', () => {
  it('closes fully: margin comes back with the PnL, the fee is charged, the books balance', () => {
    const { futures, free, books, source } = rig();
    const start = free();
    const p = futures.open('acc-1', open('LONG', '1000')).position;
    moveTo(source, '62000.00', '62000.50'); // bid 61938
    const out = futures.close('acc-1', close(p.positionId));
    // (61938 − 60060.51) × 0.166498 = 312.6...: floor 8 dp, checked against the exact product
    assert.equal(out.closePrice, '61938');
    assert.equal(out.pnl, D('61938').sub(D('60060.51')).mul(D('0.166498')).toString());
    assert.equal(out.position.status, 'CLOSED');
    assert.equal(out.position.closeReason, 'USER');
    assert.equal(out.liquidated, false);
    const fees = D(out.position.fees);
    assert.equal(free().toString(), start.add(D(out.pnl)).sub(fees).toString());
    assert.equal(out.position.margin, '0');
    assert.equal(futures.openPositions('acc-1').length, 0);
    const r = books();
    assert.equal(r.assets.find((a) => a.asset === 'USDT')?.system.RESERVED, '0');
  });

  it('a SHORT profits when the price falls and loses when it rises', () => {
    const { futures, free, source } = rig();
    const start = free();
    const win = futures.open('acc-1', open('SHORT', '1000', 5)).position;
    moveTo(source, '58000.00', '58000.50'); // ask 58058.50
    const w = futures.close('acc-1', close(win.positionId));
    assert.ok(D(w.pnl).isPositive());
    moveTo(source, '60000.00', '60000.50');
    const lose = futures.open('acc-1', open('SHORT', '1000', 5)).position;
    moveTo(source, '60500.00', '60500.50');
    const l = futures.close('acc-1', close(lose.positionId));
    assert.ok(D(l.pnl).isNegative());
    assert.ok(free().lt(start.add(D(w.pnl))));
  });

  it('partial close: proportional margin, the rest stays open, then the last part takes the remainder', () => {
    const { futures, free, books } = rig();
    const p = futures.open('acc-1', open('LONG', '1000')).position; // 0.166498, margin 999.9954794
    const half = futures.close('acc-1', close(p.positionId, '0.083249'));
    assert.deepEqual([half.position.status, half.position.quantity, half.closedQuantity], ['OPEN', '0.083249', '0.083249']);
    assert.equal(half.position.margin, D('999.9954794').sub(D('999.9954794').mul(D('0.083249')).div(D('0.166498'), 8, 'floor')).toString());
    assert.equal(half.position.liquidationPrice, p.liquidationPrice);
    books();
    const rest = futures.close('acc-1', close(p.positionId));
    assert.deepEqual([rest.position.status, rest.position.quantity, rest.position.margin, rest.closedQuantity], ['CLOSED', '0', '0', '0.083249']);
    assert.equal(D(rest.position.realizedPnl).toString(), D(half.pnl).add(D(rest.pnl)).toString());
    assert.equal(D(rest.position.fees).toString(), D(half.fee).add(D(rest.fee)).add(D(p.fees)).toString());
    assert.ok(!free().isNegative());
    books();
  });

  it('validates the closed quantity: positive, not above the position, on the step, not leaving dust', () => {
    const { futures } = rig();
    const p = futures.open('acc-1', open('LONG', '1000')).position;
    expectAppError(() => futures.close('acc-1', close(p.positionId, '0')), 'INVALID_QUANTITY');
    expectAppError(() => futures.close('acc-1', close(p.positionId, '1')), 'INVALID_QUANTITY');
    expectAppError(() => futures.close('acc-1', close(p.positionId, '0.0830005')), 'INVALID_QUANTITY');
    expectAppError(() => futures.close('acc-1', close(p.positionId, '0.166497')), 'INVALID_QUANTITY'); // leaves 0.000001 < min
    assert.equal(futures.get('acc-1', p.positionId)?.quantity, '0.166498');
  });

  it('a closed position cannot be closed again with a new key', () => {
    const { futures } = rig();
    const p = futures.open('acc-1', open('LONG', '300', 3)).position;
    futures.close('acc-1', close(p.positionId));
    assert.equal(expectAppError(() => futures.close('acc-1', close(p.positionId)), 'INVALID_REQUEST').httpStatus, 409);
  });
});

describe('futures service: liquidation', () => {
  it('a LONG whose price falls to the liquidation price is closed by the checker; the loss is exactly the margin', () => {
    const { futures, free, books, source } = rig();
    const p = futures.open('acc-1', open('LONG', '1000')).position;
    const afterOpen = free();
    moveTo(source, '55000.00', '55000.50'); // bid 54945: above the liquidation price 54354.77
    assert.equal(futures.checkLiquidations(), 0);
    assert.equal(futures.get('acc-1', p.positionId)?.risk !== null, true);
    moveTo(source, '54300.00', '54300.50'); // bid 54245.7: through it
    assert.equal(futures.checkLiquidations(), 1);
    const done = futures.get('acc-1', p.positionId);
    assert.deepEqual([done?.status, done?.closeReason, done?.margin, done?.closePrice], ['LIQUIDATED', 'LIQUIDATION', '0', '54245.7']);
    assert.equal(done?.realizedPnl, `-${p.margin}`);
    assert.equal(free().toString(), afterOpen.toString()); // margin was already taken; nothing more is lost, nothing is returned
    assert.equal(futures.checkLiquidations(), 0);
    books();
  });

  it('a SHORT is liquidated when the ask reaches its liquidation price', () => {
    const { futures, free, books, source } = rig();
    const p = futures.open('acc-1', open('SHORT', '1000')).position; // liquidation 65634.3
    const afterOpen = free();
    moveTo(source, '65600.00', '65600.50'); // ask 65666.1 ≥ 65634.3
    assert.equal(futures.checkLiquidations(), 1);
    assert.equal(futures.get('acc-1', p.positionId)?.status, 'LIQUIDATED');
    assert.equal(free().toString(), afterOpen.toString());
    books();
  });

  it('a gap far beyond the liquidation price still costs only the margin (the balance never goes negative)', () => {
    const { futures, free, books, source } = rig();
    const start = free();
    const p = futures.open('acc-1', open('LONG', '2000', 20)).position;
    moveTo(source, '30000.00', '30000.50');
    assert.equal(futures.checkLiquidations(), 1);
    assert.equal(start.sub(free()).toString(), D(p.margin).add(D(p.fees)).toString());
    assert.ok(!free().isNegative());
    books();
  });

  it('closing at a price already beyond the liquidation price is a liquidation, not a normal close', () => {
    const { futures, free, books, source } = rig();
    const p = futures.open('acc-1', open('LONG', '1000')).position;
    const afterOpen = free();
    moveTo(source, '50000.00', '50000.50');
    const out = futures.close('acc-1', close(p.positionId, '0.083249'));
    assert.deepEqual([out.liquidated, out.position.status, out.closedQuantity, out.net], [true, 'LIQUIDATED', '0.166498', '0']);
    assert.equal(free().toString(), afterOpen.toString());
    books();
  });

  it('does nothing without a live price, and never touches other pairs or users\' healthy positions', () => {
    const { futures, source } = rig();
    futures.open('acc-1', open('LONG', '1000'));
    futures.open('acc-2', open('LONG', '100', 2));
    source.failure = { ok: false, reason: 'STALE', message: 'stale' };
    moveTo(source, '40000.00', '40000.50');
    assert.equal(futures.checkLiquidations(), 0);
    source.failure = null;
    assert.equal(futures.checkLiquidations(), 1); // acc-1 only: 2x has its liquidation near half the price
    assert.equal(futures.openPositions('acc-2').length, 1);
  });
});

describe('futures service: access, history, accounting', () => {
  it('a user sees and changes only their own positions', () => {
    const { futures } = rig();
    const p = futures.open('acc-1', open('LONG', '300', 3)).position;
    assert.equal(futures.get('acc-2', p.positionId), null);
    assert.deepEqual(futures.openPositions('acc-2'), []);
    assert.equal(expectAppError(() => futures.close('acc-2', close(p.positionId)), 'NOT_FOUND').httpStatus, 404);
    assert.equal(futures.get('acc-1', p.positionId)?.status, 'OPEN');
  });

  it('history lists closed and liquidated positions newest first with a cursor', () => {
    const { futures, source } = rig();
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const p = futures.open('acc-1', open('LONG', '300', 3)).position;
      ids.push(p.positionId);
      if (i === 3) {
        moveTo(source, '30000.00', '30000.50');
        futures.checkLiquidations();
        moveTo(source, '60000.00', '60000.50');
      } else futures.close('acc-1', close(p.positionId));
    }
    futures.open('acc-1', open('LONG', '300', 3)); // stays open: not in the history
    const first = futures.history('acc-1', { limit: 2, before: null });
    assert.deepEqual(first.items.map((i) => i.positionId), [ids[4], ids[3]]);
    assert.equal(first.items[1]?.status, 'LIQUIDATED');
    assert.notEqual(first.nextCursor, null);
    const second = futures.history('acc-1', { limit: 2, before: Number(first.nextCursor) });
    assert.deepEqual(second.items.map((i) => i.positionId), [ids[2], ids[1]]);
    const third = futures.history('acc-1', { limit: 2, before: Number(second.nextCursor) });
    assert.deepEqual([third.items.map((i) => i.positionId), third.nextCursor], [[ids[0]], null]);
    assert.deepEqual(futures.history('acc-2', { limit: 10, before: null }).items, []);
  });

  it('a long sequence — opens, partial closes, a liquidation, an account reset with a position — keeps every identity', () => {
    const { futures, ledger, db, free, books, source } = rig({ initialQuoteBalance: D('50000') });
    const a = futures.open('acc-1', open('LONG', '3000', 8)).position;
    const b = futures.open('acc-1', open('SHORT', '2000', 12)).position;
    futures.open('acc-2', open('LONG', '1000', 5));
    books();
    moveTo(source, '61000.00', '61000.50');
    futures.close('acc-1', close(a.positionId, '0.1'));
    books();
    moveTo(source, '70000.00', '70000.50'); // acc-1's SHORT 12x is liquidated (its liquidation is ~64.9k)
    assert.equal(futures.checkLiquidations() >= 1, true);
    assert.equal(futures.get('acc-1', b.positionId)?.status, 'LIQUIDATED');
    books();
    moveTo(source, '60000.00', '60000.50');
    futures.close('acc-1', close(a.positionId));
    assert.ok(!free().isNegative());
    books();
    // Reset while a position is open: its margin leaves RESERVED together with the account.
    futures.open('acc-1', open('LONG', '500', 5));
    ledger.resetAccount('acc-1');
    assert.equal(futures.openPositions('acc-1').length, 0);
    assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM futures_positions WHERE user_id = 'acc-1'")?.n, 0);
    assert.equal(free().toString(), '50000');
    books();
  });
});

describe('futures service: review follow-ups', () => {
  it('portfolio equity includes the margin held by open futures positions (and the live PnL)', () => {
    const { futures, portfolio, source, db } = rig();
    const p = futures.open('acc-1', open('LONG', '2000', 5)).position;
    const view = portfolio.get('acc-1');
    const fut = (view as unknown as { futures?: { margin: string; unrealizedPnl: string | null; pricesLive: boolean } }).futures;
    assert.equal(fut?.margin, p.margin);
    assert.equal(fut?.pricesLive, true);
    // 10000 − fee − spread loss: nowhere near the 7990 that ignoring the margin would show.
    const equity = D(view.totals.equity ?? '0');
    assert.ok(equity.gt(D('9900')) && equity.lt(D('10000')), `equity ${equity.toString()}`);
    assert.equal(equity.toString(), D(view.cash).add(D(p.margin)).add(D(fut?.unrealizedPnl ?? '0')).toString());
    assert.ok(D(view.totals.totalPnl ?? '0').gt(D('-100')));
    assert.equal(portfolio.snapshot('acc-1'), true);
    // Stale quote: margin only, not presented as live, and no snapshot is written from it.
    source.failure = { ok: false, reason: 'STALE', message: 'stale' };
    const stale = portfolio.get('acc-1');
    const sf = (stale as unknown as { futures?: { unrealizedPnl: string | null; pricesLive: boolean } }).futures;
    assert.deepEqual([sf?.pricesLive, sf?.unrealizedPnl], [false, null]);
    assert.equal(stale.totals.equity, D(stale.cash).add(D(p.margin)).toString());
    db.run('DELETE FROM demo_equity_snapshots');
    assert.equal(portfolio.snapshot('acc-1'), false);
    source.failure = null;
  });

  it('futures PnL in the equity is floored at the margin of each position', () => {
    const { futures, portfolio, source } = rig();
    const p = futures.open('acc-1', open('LONG', '1000', 10)).position;
    moveTo(source, '50000.00', '50000.50');
    const fut = (portfolio.get('acc-1') as unknown as { futures?: { unrealizedPnl: string | null } }).futures;
    assert.equal(fut?.unrealizedPnl, `-${p.margin}`);
  });

  it('the liquidation checker waits while the liquidity guard refuses the price', () => {
    let blocked: string | null = 'price deviates';
    const { futures, source } = rig({}, { priceGuard: () => blocked });
    const p = futures.open('acc-1', open('LONG', '1000')).position;
    moveTo(source, '54000.00', '54000.50');
    assert.equal(futures.checkLiquidations(), 0);
    assert.equal(futures.get('acc-1', p.positionId)?.status, 'OPEN');
    blocked = null;
    assert.equal(futures.checkLiquidations(), 1);
  });

  it('a liquidation tells the outside world (audit and notification hooks), once', () => {
    const seen: string[] = [];
    const { futures, source } = rig({}, { onLiquidated: (userId: string, position: { positionId: string }) => seen.push(`${userId}:${position.positionId}`) });
    const p = futures.open('acc-1', open('LONG', '1000')).position;
    moveTo(source, '54000.00', '54000.50');
    futures.checkLiquidations();
    futures.checkLiquidations();
    assert.deepEqual(seen, [`acc-1:${p.positionId}`]);
  });

  it('old idempotency rows are pruned, recent ones kept', () => {
    const { futures, db, clock } = rig();
    futures.open('acc-1', open('LONG', '300', 3));
    clock.advance(3 * 86_400_000);
    futures.open('acc-1', open('LONG', '300', 3));
    assert.equal(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM futures_requests')?.n, 2);
    assert.equal(futures.pruneRequests(), 1);
    assert.equal(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM futures_requests')?.n, 1);
  });
});
