/**
 * Phase 12, trading engine: the wake index. The matching round asks the database only for the orders
 * whose level the price has reached. These tests prove it wakes exactly the orders the full scan of
 * Phase 11 would have woken, keeps the index columns right through every change of an order, and that
 * a failure inside a fill leaves nothing half-done.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { triggerHit, waitingForTrigger, wakeOf, watchedPrice } from '../src/demo-trading/conditional.ts';
import type { DemoOrder } from '../src/contracts/api-types.ts';
import type { PlaceOrderInput } from '../src/demo-trading/demo-ledger.ts';
import { Decimal } from '../src/common/decimal.ts';
import type { Database } from '../src/db/database.ts';
import { MIGRATIONS } from '../src/db/migrations.ts';
import { D } from './helpers.ts';
import { addUser, assertInvariants, limitOrder, market, setup } from './ledger-harness.ts';

type Cond = 'STOP_MARKET' | 'STOP_LIMIT' | 'TAKE_PROFIT';
const cond = (id: string, type: Cond, side: 'BUY' | 'SELL', quantity: string, stop: string, limitPrice: string | null = null): PlaceOrderInput => ({
  clientOrderId: id, symbol: null, side, quantity: D(quantity), maxSlippagePercent: null, type, stopPrice: D(stop), ...(limitPrice === null ? {} : { limitPrice: D(limitPrice) }),
});

/** A deep book around `mid`, so every woken order fills completely. */
function book(source: { bids: unknown; asks: unknown }, mid: number): void {
  source.bids = [{ price: D(mid.toFixed(2)), size: D('1000000') }];
  source.asks = [{ price: D((mid + 0.5).toFixed(2)), size: D('1000000') }];
}

const openRows = (db: Database) =>
  db.all<{ order_id: string; user_id: string; payload: string; wake_dir: string | null; wake_price: number | null; is_open: number }>('SELECT order_id, user_id, payload, wake_dir, wake_price, is_open FROM demo_orders ORDER BY seq');

/** The Phase 11 rule, on exact decimals, for one open order at the current quote. */
function shouldWake(order: DemoOrder, quote: { bid: Decimal; ask: Decimal }): boolean {
  if (!order.open) return false;
  if (waitingForTrigger(order)) return triggerHit(order.trigger ?? 'UP', D(order.stopPrice ?? '0'), watchedPrice(order.side, quote));
  const limit = D(order.limitPrice ?? '0');
  return order.side === 'BUY' ? quote.ask.lte(limit) : quote.bid.gte(limit);
}

/** Small deterministic generator (mulberry32): the test is the same on every run. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('Phase 12 engine: the wake index', () => {
  it('wakes exactly the orders a full scan would wake — 600 orders of every type through a 120-step price walk', () => {
    const { ledger, source, db } = setup({ maxOpenOrders: 500, maxNotional: D('10000000'), initialQuoteBalance: D('100000000'), limitPriceBandPercent: D('90') });
    const random = rng(20261111);
    let mid = 60_000;
    book(source, mid);
    const users = Array.from({ length: 6 }, (_, i) => `eng-${i}`);
    for (const id of users) {
      addUser(db, id);
      ledger.ensureAccount(id);
      ledger.placeOrder(id, market(`seed-${id}`, 'BUY', '50'));
    }
    const quoteNow = () => {
      const context = source.getExecutionContext();
      assert.ok(context.ok);
      return context.quote;
    };
    let placed = 0;
    const place = (user: string) => {
      const q = quoteNow();
      const side = random() < 0.5 ? 'BUY' : 'SELL';
      const far = (pct: number) => Number(side === 'BUY' ? q.ask.toString() : q.bid.toString()) * (1 + pct / 100);
      const offset = 0.05 + random() * 3; // percent away from the price
      const kind = Math.floor(random() * 4);
      const id = `o-${placed++}`;
      const px = (n: number) => n.toFixed(2);
      try {
        if (kind === 0) ledger.placeOrder(user, limitOrder(id, side, '0.01', px(far(side === 'BUY' ? -offset : offset))));
        else if (kind === 1) ledger.placeOrder(user, cond(id, 'STOP_MARKET', side, '0.01', px(far(side === 'BUY' ? offset : -offset))));
        else if (kind === 2) ledger.placeOrder(user, cond(id, 'TAKE_PROFIT', side, '0.01', px(far(side === 'BUY' ? -offset : offset))));
        else {
          const stop = far(side === 'BUY' ? offset : -offset);
          ledger.placeOrder(user, cond(id, 'STOP_LIMIT', side, '0.01', px(stop), px(stop * (side === 'BUY' ? 1.002 : 0.998))));
        }
      } catch {
        // A validation refusal (a level too close after rounding) is fine: the order simply is not there.
      }
    };
    for (let i = 0; i < 600; i++) place(users[i % users.length] as string);
    const waitingAtStart = openRows(db).filter((r) => r.is_open === 1).length;
    assert.ok(waitingAtStart > 400, `enough orders wait: ${waitingAtStart}`);

    let woken = 0;
    for (let step = 0; step < 120; step++) {
      mid = Math.max(40_000, mid * (1 + (random() - 0.5) * 0.012));
      book(source, mid);
      const quote = quoteNow();
      const before = openRows(db).filter((r) => r.is_open === 1);
      const expected = new Set(before.filter((r) => shouldWake(JSON.parse(r.payload) as DemoOrder, quote)).map((r) => r.order_id));
      ledger.matchOpenOrders();
      const after = new Map(openRows(db).map((r) => [r.order_id, JSON.parse(r.payload) as DemoOrder]));
      for (const row of before) {
        const was = JSON.parse(row.payload) as DemoOrder;
        const now = after.get(row.order_id) as DemoOrder;
        const changed = now.status !== was.status || now.triggered !== was.triggered || now.filledQuantity !== was.filledQuantity;
        assert.equal(changed, expected.has(row.order_id), `step ${step}: ${was.type} ${was.side} stop ${was.stopPrice} limit ${was.limitPrice} at bid ${quote.bid} ask ${quote.ask}`);
        if (changed) woken += 1;
      }
      // Nothing that should have woken is still asleep after the round (a triggered order may rest as a limit).
      for (const [, order] of after) if (order.open && waitingForTrigger(order)) assert.equal(shouldWake(order, quote), false);
    }
    assert.ok(woken > 150, `the walk woke a meaningful share: ${woken}`);
    for (const id of users) assertInvariants(ledger, db, id);
  });

  it('the index columns follow the order through placing, triggering, resting, filling and cancelling', () => {
    const { ledger, source, db } = setup();
    book(source, 60_000);
    ledger.placeOrder('acc-1', market('b1', 'BUY', '0.05'));
    const check = () => {
      for (const row of openRows(db)) {
        const wake = wakeOf(JSON.parse(row.payload) as DemoOrder);
        assert.equal(row.wake_dir, row.is_open === 1 ? wake?.dir : row.wake_dir === null ? null : row.wake_dir, row.order_id);
        if (row.is_open === 1) {
          assert.ok(wake !== null);
          assert.equal(row.wake_dir, wake.dir);
          assert.equal(row.wake_price, wake.price);
        } else {
          assert.equal(wake, null);
        }
      }
    };
    const stop = ledger.placeOrder('acc-1', cond('s1', 'STOP_MARKET', 'SELL', '0.01', '59000')).order;
    const lim = ledger.placeOrder('acc-1', limitOrder('l1', 'SELL', '0.01', '61000')).order;
    const stopLimit = ledger.placeOrder('acc-1', cond('sl1', 'STOP_LIMIT', 'SELL', '0.01', '59500', '59490')).order;
    check();
    const row = (id: string) => db.get<{ wake_dir: string | null; wake_price: number | null; is_open: number }>('SELECT wake_dir, wake_price, is_open FROM demo_orders WHERE order_id = ?', id);
    assert.deepEqual({ ...row(stop.orderId) }, { wake_dir: 'DOWN', wake_price: 59000, is_open: 1 });
    assert.deepEqual({ ...row(lim.orderId) }, { wake_dir: 'UP', wake_price: 61000, is_open: 1 });

    // The stop-limit triggers but the bid is under its limit: it rests as a limit, the index says «UP at 59490».
    book(source, 59_300); // VeltriX bid 59240.7 — under the stop 59500 and under the limit 59490
    assert.equal(ledger.matchOpenOrders(), 1);
    assert.deepEqual({ ...row(stopLimit.orderId) }, { wake_dir: 'UP', wake_price: 59490, is_open: 1 });
    check();
    // The price comes back: the resting limit fills; the row leaves the index.
    book(source, 59_600);
    assert.equal(ledger.matchOpenOrders(), 1);
    assert.equal(row(stopLimit.orderId)?.is_open, 0);
    ledger.cancelOrder('acc-1', lim.orderId);
    assert.equal(row(lim.orderId)?.is_open, 0);
    check();
    assertInvariants(ledger, db);
  });

  it('the upgrade fills the index for orders that were already open (migration 13)', () => {
    const { ledger, source, db } = setup();
    book(source, 60_000);
    ledger.placeOrder('acc-1', market('b1', 'BUY', '0.05'));
    ledger.placeOrder('acc-1', cond('s1', 'STOP_MARKET', 'SELL', '0.01', '59000'));
    ledger.placeOrder('acc-1', cond('t1', 'TAKE_PROFIT', 'SELL', '0.01', '61000'));
    ledger.placeOrder('acc-1', limitOrder('l1', 'BUY', '0.01', '58000'));
    const want = openRows(db).map((r) => [r.order_id, r.wake_dir, r.wake_price]);
    // The state before the upgrade: no index columns.
    db.exec('DROP INDEX demo_orders_wake');
    db.exec('ALTER TABLE demo_orders DROP COLUMN wake_dir');
    db.exec('ALTER TABLE demo_orders DROP COLUMN wake_price');
    db.exec(MIGRATIONS.find((m) => m.version === 13)?.sql ?? '');
    assert.deepEqual(openRows(db).map((r) => [r.order_id, r.wake_dir, r.wake_price]), want);
    // And the round works on the upgraded rows.
    book(source, 58_900);
    assert.equal(ledger.matchOpenOrders(), 1, 'the stop-loss');
  });

  it('the round reads the index: four range searches, no scan of the open orders', () => {
    const { db } = setup();
    const pick = (side: string, dir: string) => `SELECT seq, order_id, user_id, payload FROM demo_orders INDEXED BY demo_orders_wake WHERE is_open = 1 AND symbol = ? AND side = '${side}' AND wake_dir = '${dir}' AND wake_price ${dir === 'DOWN' ? '>=' : '<='} ?`;
    const sql = `${pick('BUY', 'DOWN')} UNION ALL ${pick('BUY', 'UP')} UNION ALL ${pick('SELL', 'UP')} UNION ALL ${pick('SELL', 'DOWN')} ORDER BY seq ASC`;
    const plan = db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, 'BTCUSDT', 1, 'BTCUSDT', 1, 'BTCUSDT', 1, 'BTCUSDT', 1).map((r) => r.detail);
    const searches = plan.filter((d) => /SEARCH demo_orders USING INDEX demo_orders_wake \(symbol=\? AND side=\? AND wake_dir=\? AND wake_price[<>]\?\)/.test(d));
    assert.equal(searches.length, 4, plan.join(' | '));
    assert.ok(!plan.some((d) => /^SCAN demo_orders/.test(d)), plan.join(' | '));
  });
});

describe('Phase 12 engine: nothing half-done, nothing done twice', () => {
  it('a failure inside the trigger transaction changes nothing; the next round does the whole thing once', () => {
    const { ledger, source, db } = setup();
    book(source, 60_000);
    ledger.placeOrder('acc-1', market('b1', 'BUY', '0.05'));
    const stop = ledger.placeOrder('acc-1', cond('s1', 'STOP_MARKET', 'SELL', '0.02', '59000')).order;
    const snapshot = () => ({
      balances: ledger.getAccount('acc-1').balances.map((b) => [b.asset, b.free, b.locked]),
      ledgerRows: db.get<{ n: number }>('SELECT COUNT(*) AS n FROM demo_ledger')?.n,
      trades: db.get<{ n: number }>('SELECT COUNT(*) AS n FROM demo_trades')?.n,
      order: db.get<{ payload: string }>('SELECT payload FROM demo_orders WHERE order_id = ?', stop.orderId)?.payload,
    });
    const before = snapshot();
    let failures = 0;
    ledger.setEvents({
      onOrderExecuted: () => {
        failures += 1;
        throw new Error('the notification store is down');
      },
    });
    book(source, 58_900);
    assert.equal(ledger.matchOpenOrders(), 0, 'the fill was rolled back as a whole');
    assert.equal(failures, 1);
    assert.deepEqual(snapshot(), before, 'no trigger mark, no trade, no ledger row, no balance change');

    ledger.setEvents({});
    assert.equal(ledger.matchOpenOrders(), 1);
    const done = ledger.getOrder('acc-1', stop.orderId);
    assert.deepEqual([done?.status, done?.filledQuantity, done?.triggered], ['FILLED', '0.02', true]);
    // A second round at the same price finds nothing: no order is executed twice.
    assert.equal(ledger.matchOpenOrders(), 0);
    assert.equal(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM demo_trades WHERE order_id = ?', stop.orderId)?.n, 1);
    assertInvariants(ledger, db);
  });

  it('the same request sent five times creates one order and one reservation', () => {
    const { ledger, source, db } = setup();
    book(source, 60_000);
    ledger.placeOrder('acc-1', market('b1', 'BUY', '0.05'));
    const ids = new Set<string>();
    let replays = 0;
    for (let i = 0; i < 5; i++) {
      const out = ledger.placeOrder('acc-1', cond('same-id', 'STOP_MARKET', 'SELL', '0.01', '59000'));
      ids.add(out.order.orderId);
      if (out.replayed) replays += 1;
    }
    assert.deepEqual([ids.size, replays], [1, 4]);
    assert.equal(ledger.getAccount('acc-1').balances.find((b) => b.asset === 'BTC')?.locked, '0.01');
    // The same id with other parameters is refused, not silently replaced.
    assert.throws(() => ledger.placeOrder('acc-1', cond('same-id', 'STOP_MARKET', 'SELL', '0.02', '59000')), /IDEMPOTENCY|уже|already/i);
    assertInvariants(ledger, db);
  });
});
