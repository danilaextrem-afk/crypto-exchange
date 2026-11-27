/**
 * Phase 11: trading performance and the journal, computed from what a REAL DemoLedger wrote while the
 * test moved the order book — wins, losses, fees and realized P&L must agree with the ledger's own
 * stored positions to the last digit.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Decimal } from '../src/common/decimal.ts';
import { JournalService, csvCell, parseJournalUpdate } from '../src/journal/journal-service.ts';
import { tradeEvents, tradingPerformance } from '../src/portfolio/performance.ts';
import type { LedgerRow } from '../src/portfolio/performance.ts';
import { D } from './helpers.ts';
import { expectAppError, limitOrder, market, moveTo, setup } from './ledger-harness.ts';

const rows = (db: ReturnType<typeof setup>['db'], user = 'acc-1') => db.all<LedgerRow>('SELECT seq, kind, asset, amount, order_id, created_at FROM demo_ledger WHERE user_id = ? ORDER BY seq', user);

/** buy 0.01 @ ~60060.51, sell 0.005 higher (win), sell 0.005 lower (loss); plus a filled limit buy. */
function scenario() {
  const s = setup();
  const { ledger, source, clock } = s;
  ledger.placeOrder('acc-1', market('perf-buy-0001', 'BUY', '0.01'));
  clock.advance(60_000);
  moveTo(source, '62000', '62010'); // VeltriX bid 61938
  ledger.placeOrder('acc-1', market('perf-sell-001', 'SELL', '0.005'));
  clock.advance(60_000);
  moveTo(source, '58000', '58010'); // VeltriX bid 57942
  ledger.placeOrder('acc-1', market('perf-sell-002', 'SELL', '0.005'));
  clock.advance(60_000);
  ledger.placeOrder('acc-1', limitOrder('perf-lim-0001', 'BUY', '0.002', '59000')); // marketable: ask 58068.01
  return s;
}

describe('Phase 11: performance from the ledger', () => {
  it('one event per fill; the realized results sum to the realized P&L the ledger stored', () => {
    const { db, ledger } = scenario();
    const events = tradeEvents(rows(db), 'USDT', 8);
    assert.deepEqual(events.map((e) => [e.side, e.quantity]), [['BUY', '0.01'], ['SELL', '0.005'], ['SELL', '0.005'], ['BUY', '0.002']]);
    const sum = events.reduce((acc, e) => (e.realizedPnl === null ? acc : acc.add(D(e.realizedPnl))), Decimal.ZERO);
    const stored = ledger.positions('acc-1').find((p) => p.asset === 'BTC')!.realizedPnl;
    assert.equal(sum.toString(), stored.toString());
    assert.ok(D(events[1]!.realizedPnl!).isPositive(), 'sold higher: a win');
    assert.ok(D(events[2]!.realizedPnl!).isNegative(), 'sold lower: a loss');
  });

  it('totals: wins/losses, win rate, fees = the FEE entries, volume, per pair, funding; DEMO has no withdrawals', () => {
    const { db, clock } = scenario();
    const perf = tradingPerformance({ rows: rows(db), quoteAsset: 'USDT', precision: 8, unrealizedPnl: '1.5', now: clock.now(), feeDays: 30 });
    const t = perf.totals;
    assert.deepEqual([t.orders, t.buys, t.sells, t.wins, t.losses, t.winRatePercent], [4, 2, 2, 1, 1, '50']);
    const feeEntries = rows(db).filter((r) => r.kind === 'FEE').reduce((a, r) => a.add(D(r.amount).abs()), Decimal.ZERO);
    assert.equal(t.fees, feeEntries.toString());
    assert.equal(D(t.totalPnl!).toString(), D(t.realizedPnl).add(D('1.5')).toString());
    assert.ok(D(t.profitFactor!).isPositive());
    assert.equal(perf.pairs.length, 1);
    assert.equal(perf.pairs[0]!.symbol, 'BTCUSDT');
    assert.equal(perf.pairs[0]!.bought, '0.012');
    assert.equal(perf.pairs[0]!.sold, '0.01');
    assert.deepEqual(perf.funding.map((f) => [f.kind, f.amount]), [['INITIAL_DEPOSIT', '10000']]);
    assert.equal(perf.payoutsSupported, false);
    assert.equal(perf.feesByDay.reduce((a, d) => a.add(D(d.amount)), Decimal.ZERO).toString(), t.fees);
    assert.equal(perf.recentTrades[0]!.orderId, rows(db).filter((r) => r.kind === 'TRADE').at(-1)!.order_id, 'newest first');
  });

  it('an empty account: zeros and nulls, never invented ratios', () => {
    const { ledger, db, clock } = setup();
    ledger.ensureAccount('acc-1');
    const perf = tradingPerformance({ rows: rows(db), quoteAsset: 'USDT', precision: 8, unrealizedPnl: null, now: clock.now(), feeDays: 30 });
    assert.deepEqual([perf.totals.orders, perf.totals.winRatePercent, perf.totals.profitFactor, perf.totals.totalPnl, perf.pairs.length], [0, null, null, null, 0]);
  });

  it('after an account reset, results start from zero again', () => {
    const { ledger, db, clock } = scenario();
    ledger.resetAccount('acc-1');
    ledger.placeOrder('acc-1', market('perf-after-01', 'BUY', '0.001'));
    const perf = tradingPerformance({ rows: rows(db), quoteAsset: 'USDT', precision: 8, unrealizedPnl: null, now: clock.now(), feeDays: 30 });
    assert.equal(perf.totals.orders, 1);
    assert.equal(perf.totals.realizedPnl, '0');
  });
});

describe('Phase 11: trading journal', () => {
  function journal() {
    const s = scenario();
    const service = new JournalService({ db: s.db, clock: s.clock, events: (u) => tradeEvents(rows(s.db, u), 'USDT', 8), precision: 8 });
    const ids = s.ledger.listOrders('acc-1', { limit: 50, before: null, symbol: null }).items.map((o) => o.orderId);
    return { ...s, service, ids };
  }

  it('entries are the executed orders with their realized result; notes, tags and reasons are saved and cleared', () => {
    const { service, ids, clock } = journal();
    const page = service.list('acc-1', { limit: 50, offset: 0, symbol: null, tag: null });
    assert.equal(page.items.length, 4);
    const sellWin = page.items.find((e) => e.side === 'SELL' && D(e.realizedPnl ?? '0').isPositive())!;
    clock.advance(1000);
    const saved = service.update('acc-1', sellWin.orderId, parseJournalUpdate({ note: 'Фиксация на сопротивлении', tags: ['Breakout', 'breakout', 'swing'], entryReason: 'пробой уровня', exitReason: 'цель' }));
    assert.deepEqual([saved.note, saved.tags, saved.entryReason, saved.exitReason], ['Фиксация на сопротивлении', ['breakout', 'swing'], 'пробой уровня', 'цель']);
    assert.ok(saved.journalUpdatedAt !== null);
    const partial = service.update('acc-1', sellWin.orderId, parseJournalUpdate({ note: null }));
    assert.deepEqual([partial.note, partial.tags], [null, ['breakout', 'swing']], 'omitted fields keep their value, null clears');
    assert.equal(service.list('acc-1', { limit: 50, offset: 0, symbol: null, tag: 'swing' }).items.length, 1);
    assert.equal(service.remove('acc-1', sellWin.orderId).journalUpdatedAt, null);
    assert.ok(ids.length >= 4);
  });

  it('stats per tag (the user\'s strategies): wins, losses and win rate from the realized results', () => {
    const { service } = journal();
    const items = service.list('acc-1', { limit: 50, offset: 0, symbol: null, tag: null }).items;
    for (const e of items.filter((x) => x.side === 'SELL')) service.update('acc-1', e.orderId, { tags: ['scalp'] });
    const stats = service.stats('acc-1', []);
    const scalp = stats.byTag.find((t) => t.tag === 'scalp')!;
    assert.deepEqual([scalp.sells, scalp.wins, scalp.losses, scalp.winRatePercent], [2, 1, 1, '50']);
    assert.deepEqual([stats.entries, stats.annotated], [4, 2]);
  });

  it('only the owner: another account gets 404; validation refuses bad tags, long text and unknown fields', () => {
    const { service, ids } = journal();
    expectAppError(() => service.get('acc-2', ids[0]!), 'NOT_FOUND');
    expectAppError(() => service.update('acc-2', ids[0]!, { note: 'x' }), 'NOT_FOUND');
    expectAppError(() => parseJournalUpdate({ tags: ['<script>'] }), 'INVALID_REQUEST');
    expectAppError(() => parseJournalUpdate({ tags: Array.from({ length: 9 }, (_, i) => `t${i}`) }), 'INVALID_REQUEST');
    expectAppError(() => parseJournalUpdate({ note: 'x'.repeat(2001) }), 'INVALID_REQUEST');
    expectAppError(() => parseJournalUpdate({ pnl: '1000' }), 'INVALID_REQUEST');
    assert.equal(parseJournalUpdate({ note: 'a\u0000b\u0007c' }).note, 'abc', 'control characters are stripped');
  });

  it('CSV export: every executed order, quoted cells, formulas neutralised, BOM for spreadsheets', () => {
    const { service } = journal();
    const first = service.list('acc-1', { limit: 1, offset: 0, symbol: null, tag: null }).items[0]!;
    service.update('acc-1', first.orderId, { note: '=HYPERLINK("http://evil")', entryReason: 'план, "по тренду"' });
    const csv = service.exportCsv('acc-1');
    assert.ok(csv.startsWith('﻿date_utc,order_id,symbol'));
    assert.equal(csv.trim().split('\n').length, 5, 'header + 4 orders');
    assert.ok(csv.includes(`"'=HYPERLINK(""http://evil"")"`), 'a formula is neutralised and quoted');
    assert.ok(csv.includes('"план, ""по тренду"""'));
    assert.equal(csvCell('-12.5'), '-12.5', 'negative numbers stay numbers');
  });
});
