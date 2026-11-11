/**
 * Phase 12, internal accounting: every user posting has an opposite posting on a system account;
 * the reconciliation proves the books balance and catches a balance that was changed behind the
 * ledger's back. (Every other ledger test also runs the reconciliation — see ledger-harness.ts.)
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ReconciliationReport } from '../src/accounting/reconciliation.ts';
import { ReconciliationService } from '../src/accounting/reconciliation.ts';
import { SystemLedger } from '../src/accounting/system-ledger.ts';
import { silentLogger } from '../src/common/logger.ts';
import type { PlaceOrderInput } from '../src/demo-trading/demo-ledger.ts';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import { http, jsonPost, register, startStack, waitLive } from './e2e-support.ts';
import { D } from './helpers.ts';
import { addUser, assertInvariants, limitOrder, market, moveTo, setup } from './ledger-harness.ts';

const stop = (id: string, side: 'BUY' | 'SELL', quantity: string, stopPrice: string): PlaceOrderInput => ({ clientOrderId: id, symbol: null, side, quantity: D(quantity), maxSlippagePercent: null, type: 'STOP_MARKET', stopPrice: D(stopPrice) });
const asset = (report: ReconciliationReport, name: string) => report.assets.find((a) => a.asset === name) ?? assert.fail(`no ${name} in the report`);

describe('Phase 12 accounting: the other side of every posting', () => {
  it('a market purchase: where every unit went — market, spread, fees — to the last digit', () => {
    const { ledger, db, reconciliation } = setup();
    assert.ok(reconciliation !== undefined);
    ledger.ensureAccount('acc-1');
    let r = reconciliation.run();
    assert.deepEqual([r.ok, asset(r, 'USDT').usersFree, asset(r, 'USDT').system.ISSUANCE, asset(r, 'USDT').difference], [true, '10000', '-10000', '0']);

    // Bybit ask 60000.5 → VeltriX ask 60060.51 (0.1 % spread, rounded up to the tick). Fee 0.1 %.
    const out = ledger.placeOrder('acc-1', market('b1', 'BUY', '0.01'));
    assert.deepEqual([out.order.averagePrice, out.order.fee, out.order.spreadCost], ['60060.51', '0.6006051', '0.6001']);
    r = reconciliation.run();
    assert.equal(r.ok, true);
    const usdt = asset(r, 'USDT');
    assert.deepEqual(usdt.system, { ISSUANCE: '-10000', RESERVED: '0', MARKET: '600.005', SPREAD: '0.6001', FEES: '0.6006051' });
    assert.equal(usdt.usersFree, '9398.7942949');
    // 9398.7942949 − 10000 + 600.005 + 0.6001 + 0.6006051 = 0
    assert.equal(usdt.difference, '0');
    assert.deepEqual([asset(r, 'BTC').usersFree, asset(r, 'BTC').system.MARKET, asset(r, 'BTC').difference], ['0.01', '-0.01', '0']);
    assert.deepEqual(r.totals, { fees: { USDT: '0.6006051' }, spread: { USDT: '0.6001' }, issued: { USDT: '10000' } });
    assertInvariants(ledger, db);
  });

  it('a reservation is held on its own account and released exactly: limit, stop, OCO, cancel, trigger', () => {
    const { ledger, source, db, reconciliation } = setup();
    assert.ok(reconciliation !== undefined);
    ledger.placeOrder('acc-1', market('b1', 'BUY', '0.05'));
    const lim = ledger.placeOrder('acc-1', limitOrder('l1', 'BUY', '0.01', '59000')).order;
    ledger.placeOrder('acc-1', stop('s1', 'SELL', '0.02', '59000'));
    ledger.placeOcoOrder('acc-1', { clientOrderId: 'oco-1', symbol: null, side: 'SELL', quantity: D('0.01'), limitPrice: D('62000'), stopPrice: D('58500'), stopLimitPrice: null, maxSlippagePercent: null });
    let r = reconciliation.run();
    assert.equal(r.ok, true);
    assert.deepEqual([asset(r, 'USDT').system.RESERVED, asset(r, 'USDT').ordersReserved], ['590.59', '590.59'], '59000 × 0.01 + fee 0.1 %');
    assert.deepEqual([asset(r, 'BTC').system.RESERVED, asset(r, 'BTC').ordersReserved], ['0.03', '0.03'], 'stop 0.02 + ONE reservation for both OCO legs');
    ledger.cancelOrder('acc-1', lim.orderId);
    r = reconciliation.run();
    assert.deepEqual([asset(r, 'USDT').system.RESERVED, r.ok], ['0', true]);
    // The market falls: the stop-loss and the OCO stop leg trigger and sell; nothing stays reserved.
    moveTo(source, '58480.00', '58480.50'); // VeltriX bid 58421.52: under both stops, inside the 1 % slippage bound
    ledger.matchOpenOrders();
    r = reconciliation.run();
    assert.deepEqual([asset(r, 'BTC').system.RESERVED, asset(r, 'BTC').ordersReserved, r.ok], ['0', '0', true]);
    assertInvariants(ledger, db);
  });

  it('a reset and a second user: funds that cease to exist return to ISSUANCE, the books still balance', () => {
    const { ledger, db, reconciliation } = setup();
    assert.ok(reconciliation !== undefined);
    ledger.placeOrder('acc-1', market('b1', 'BUY', '0.05'));
    ledger.placeOrder('acc-1', limitOrder('l1', 'SELL', '0.02', '62000'));
    ledger.placeOrder('acc-2', market('b2', 'BUY', '0.01'));
    const before = reconciliation.run();
    ledger.resetAccount('acc-1');
    const r = reconciliation.run();
    assert.equal(r.ok, true, JSON.stringify(r.assets));
    assert.deepEqual([asset(r, 'BTC').system.RESERVED, asset(r, 'BTC').usersFree], ['0', '0.01'], 'only the second user holds BTC now');
    // Fees and spread already collected stay collected.
    assert.deepEqual(r.totals.fees, before.totals.fees);
    assert.deepEqual(r.totals.spread, before.totals.spread);
    assert.deepEqual(r.users, { checked: 2, total: 2, mismatched: 0, negative: 0 });
    assertInvariants(ledger, db, 'acc-1');
    assertInvariants(ledger, db, 'acc-2');
  });

  it('catches money that appeared from nowhere, a reservation that vanished and an edited system total — and fixes nothing', () => {
    const { ledger, db, reconciliation } = setup();
    assert.ok(reconciliation !== undefined);
    ledger.placeOrder('acc-1', market('b1', 'BUY', '0.05'));
    const lim = ledger.placeOrder('acc-1', limitOrder('l1', 'BUY', '0.01', '59000')).order;
    assert.equal(reconciliation.run().ok, true);

    // 1. A balance changed behind the ledger's back: +1000 USDT.
    const real = db.get<{ amount: string }>("SELECT amount FROM demo_balances WHERE user_id = 'acc-1' AND asset = 'USDT'")?.amount ?? '0';
    db.run("UPDATE demo_balances SET amount = ? WHERE user_id = 'acc-1' AND asset = 'USDT'", D(real).add(D('1000')).toString());
    let r = reconciliation.run();
    assert.equal(r.ok, false);
    assert.deepEqual([asset(r, 'USDT').difference, asset(r, 'USDT').ok, asset(r, 'BTC').ok], ['1000', false, true]);
    assert.deepEqual([r.users.mismatched, r.examples], [1, ['balance differs from ledger: acc-1 USDT']]);
    assert.equal(db.get<{ amount: string }>("SELECT amount FROM demo_balances WHERE user_id = 'acc-1' AND asset = 'USDT'")?.amount, D(real).add(D('1000')).toString(), 'the check reports, it does not «repair»');
    db.run("UPDATE demo_balances SET amount = ? WHERE user_id = 'acc-1' AND asset = 'USDT'", real);
    assert.equal(reconciliation.run().ok, true);

    // 2. A reservation disappears from an open order.
    db.run("UPDATE demo_orders SET locked = '0' WHERE order_id = ?", lim.orderId);
    r = reconciliation.run();
    assert.deepEqual([r.ok, asset(r, 'USDT').reservedDifference, asset(r, 'USDT').difference], [false, '590.59', '0']);
    db.run('UPDATE demo_orders SET locked = ? WHERE order_id = ?', '590.59', lim.orderId);

    // 3. A system total edited without a ledger row; a negative user balance.
    db.run("UPDATE system_balances SET amount = '5' WHERE account = 'FEES' AND asset = 'USDT'");
    r = reconciliation.run();
    assert.deepEqual([r.ok, r.systemMismatches], [false, ['FEES USDT']]);
    db.run("DELETE FROM system_balances WHERE account = 'FEES'");
    db.run("INSERT INTO system_balances (account, asset, amount) SELECT 'FEES', asset, amount FROM (SELECT asset, amount FROM system_ledger WHERE account = 'FEES' LIMIT 1)");
    db.run("UPDATE demo_balances SET amount = '-1' WHERE user_id = 'acc-2'");
    addUser(db, 'acc-3');
    ledger.ensureAccount('acc-2');
    db.run("UPDATE demo_balances SET amount = '-1' WHERE user_id = 'acc-2' AND asset = 'USDT'");
    r = reconciliation.run();
    assert.equal(r.users.negative, 1);
    assert.ok(r.examples.includes('negative balance: acc-2 USDT'));
  });

  it('a database from before Phase 12 gets its books opened once, from what is there; trading goes on balanced', () => {
    // Before: a ledger without the system side (the previous version of the server).
    const old = setup({}, ':memory:', false);
    old.ledger.placeOrder('acc-1', market('b1', 'BUY', '0.05'));
    old.ledger.placeOrder('acc-1', limitOrder('l1', 'SELL', '0.02', '62000'));
    old.ledger.placeOrder('acc-1', limitOrder('l2', 'BUY', '0.01', '59000'));
    assert.equal(old.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM system_ledger')?.n, 0);
    // The upgraded server starts on the same database.
    const system = new SystemLedger({ db: old.db, clock: old.clock, logger: silentLogger });
    const reconciliation = new ReconciliationService({ db: old.db, system, clock: old.clock, logger: silentLogger });
    assert.equal(reconciliation.run().ok, false, 'no system side yet');
    assert.equal(system.ensureOpening(), true);
    assert.equal(system.ensureOpening(), false, 'only once');
    const r = reconciliation.run();
    assert.equal(r.ok, true, JSON.stringify(r.assets));
    assert.deepEqual([asset(r, 'BTC').system.RESERVED, asset(r, 'USDT').system.RESERVED], ['0.02', '590.59']);
    assert.deepEqual(r.totals.fees, {}, 'history before the opening is not invented');
  });

  it('the periodic run checks the global sums every time and walks through the users in turn', () => {
    const { ledger, db, reconciliation } = setup();
    assert.ok(reconciliation !== undefined);
    for (let i = 0; i < 7; i++) {
      addUser(db, `u-${i}`);
      ledger.placeOrder(`u-${i}`, market(`b-${i}`, 'BUY', '0.01'));
    }
    const seen = new Set<number>();
    for (let round = 0; round < 3; round++) {
      const r: ReconciliationReport = reconciliation.run({ users: 3 });
      assert.deepEqual([r.ok, r.users.checked, r.users.total], [true, 3, 7]);
      seen.add(r.users.checked);
    }
    // A tampered user outside the first sample is found within a full circle of the walk.
    db.run("UPDATE demo_balances SET amount = '1' WHERE user_id = 'u-6' AND asset = 'BTC'");
    let found = false;
    for (let round = 0; round < 4 && !found; round++) {
      const r: ReconciliationReport = reconciliation.run({ users: 3 });
      assert.equal(asset(r, 'BTC').ok, false, 'the global sum sees it at once');
      found = r.users.mismatched === 1;
    }
    assert.equal(found, true);
  });
});

describe('Phase 12 accounting through the real server', () => {
  const OPS_TOKEN = 'ops-token-for-tests-only-0123456789abcdef';

  it('register, trade, open orders, delete the account: the books balance at every step; the report is ops-only and has no personal data', async () => {
    const bybit = new FakeBybitServer({ deltaIntervalMs: 50 });
    const stack = await startStack(await bybit.start(), { OPS_TOKEN, RECONCILE_INTERVAL_MS: '0' });
    try {
    await waitLive(stack);
    const ops = async () => {
      const res = await http(stack, '/v1/ops/reconciliation', { headers: { authorization: `Bearer ${OPS_TOKEN}` } });
      assert.equal(res.status, 200);
      return res.body.data as ReconciliationReport;
    };
    assert.equal((await ops()).ok, true, 'an empty exchange balances');
    const alice = await register(stack);
    const bob = await register(stack);
    for (const [user, tag] of [[alice, 'a'], [bob, 'b']] as const) {
      assert.equal((await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: `acc-buy-${tag}-01`, symbol: 'BTCUSDT', side: 'BUY', quantity: '0.02' }, user.auth))).status, 201);
      assert.equal((await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: `acc-lim-${tag}-01`, symbol: 'BTCUSDT', side: 'SELL', type: 'LIMIT', quantity: '0.01', limitPrice: '62000' }, user.auth))).status, 201);
    }
    let r = await ops();
    assert.deepEqual([r.ok, r.users.total, asset(r, 'BTC').system.RESERVED, asset(r, 'USDT').system.ISSUANCE], [true, 2, '0.02', '-20000']);
    assert.ok(D(r.totals.fees.USDT ?? '0').isPositive() && D(r.totals.spread.USDT ?? '0').isPositive());

    // Bob deletes his account with an open order and BTC on it.
    const gone = await http(stack, '/v1/me/delete', jsonPost({ password: bob.password }, bob.auth));
    assert.ok(gone.status === 200 || gone.status === 204, `delete account: ${gone.status} ${JSON.stringify(gone.body)}`);
    r = await ops();
    assert.equal(r.ok, true, JSON.stringify(r.assets));
    assert.deepEqual([r.users.total, asset(r, 'BTC').system.RESERVED, asset(r, 'BTC').usersFree], [1, '0.01', '0.01']);
    assert.equal(stack.app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM system_ledger WHERE kind = ?', 'BURN')?.n !== 0, true);

    // Reset of the remaining account.
    assert.equal((await http(stack, '/v1/demo/account/reset', { method: 'POST', headers: alice.auth })).status, 200);
    r = await ops();
    assert.deepEqual([r.ok, asset(r, 'USDT').usersFree, asset(r, 'BTC').usersFree, asset(r, 'BTC').system.RESERVED], [true, '10000', '0', '0']);

    // Who may see it, and what is inside.
    assert.equal((await http(stack, '/v1/ops/reconciliation')).status, 401);
    assert.equal((await http(stack, '/v1/ops/reconciliation', { headers: alice.auth })).status, 401);
    const text = JSON.stringify(r);
    assert.ok(!text.includes('@') && !text.includes(alice.email), 'no e-mails in the report');
    } finally {
      await stack.app.stop();
      await bybit.stop();
    }
  });

  it('a mismatch is written to the audit trail once, not on every run', async () => {
    const bybit = new FakeBybitServer({ deltaIntervalMs: 50 });
    const stack = await startStack(await bybit.start(), { OPS_TOKEN, RECONCILE_INTERVAL_MS: '0' });
    await waitLive(stack);
    await register(stack);
    stack.app.db.run("UPDATE demo_balances SET amount = '99999'");
    for (let i = 0; i < 3; i++) assert.equal(stack.app.reconciliation.run().ok, false);
    const rows = stack.app.db.all<{ details: string }>("SELECT details FROM audit_log WHERE event = 'accounting.mismatch'");
    assert.equal(rows.length, 1);
    assert.deepEqual(JSON.parse(rows[0]?.details ?? '{}'), { assets: 1, users: 1, system: 0 });
    await stack.app.stop();
    await bybit.stop();
  });
});
