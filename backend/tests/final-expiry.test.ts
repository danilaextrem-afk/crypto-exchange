/**
 * Final release — good-till-date LIMIT orders: status EXPIRED.
 * The order leaves the book at its time, what was filled stays filled, the reserved rest comes back,
 * and the books balance (assertInvariants runs the full reconciliation).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parsePlaceOrder } from '../src/api/order-request.ts';
import { D } from './helpers.ts';
import { assertInvariants, expectAppError, limitOrder, locked, moveTo, setup } from './ledger-harness.ts';

const MIN = 60_000;

describe('LIMIT orders with expiresAt', () => {
  it('waits until its time, then expires and returns the whole reservation', () => {
    const { ledger, clock, db } = setup();
    const placed = ledger.placeOrder('acc-1', { ...limitOrder('gtd-0001', 'BUY', '0.01', '59000'), expiresAt: clock.now() + 5 * MIN });
    assert.equal(placed.order.status, 'NEW');
    assert.equal(placed.order.expiresAt, clock.now() + 5 * MIN);
    assert.ok(D(locked(ledger).USDT ?? '0').isPositive());
    clock.advance(4 * MIN);
    ledger.matchOpenOrders();
    assert.equal(ledger.getOrder('acc-1', placed.order.orderId)?.status, 'NEW', 'not yet');
    clock.advance(MIN);
    ledger.matchOpenOrders();
    const order = ledger.getOrder('acc-1', placed.order.orderId);
    assert.deepEqual([order?.status, order?.open, order?.lockedAmount], ['EXPIRED', false, '0']);
    assert.equal(D(locked(ledger).USDT ?? '0').toString(), '0');
    assert.equal(ledger.getAccount('acc-1').balances.find((b) => b.asset === 'USDT')?.free, '10000');
    assertInvariants(ledger, db);
    // Cancelling an expired order is refused (it is closed), and expiring twice changes nothing.
    expectAppError(() => ledger.cancelOrder('acc-1', placed.order.orderId), 'ORDER_NOT_OPEN');
    assert.equal(ledger.expireOrders(clock.now() + MIN), 0);
  });

  it('a partly filled order keeps its fill; only the rest is returned', () => {
    const { ledger, clock, db } = setup();
    // VeltriX ask ≈ 60060.55 for 0.1 BTC; the next level is above 60061, so 0.1 of 0.15 fills now.
    const placed = ledger.placeOrder('acc-1', { ...limitOrder('gtd-0002', 'BUY', '0.15', '60061'), expiresAt: clock.now() + 2 * MIN });
    assert.equal(placed.order.status, 'PARTIALLY_FILLED');
    assert.equal(placed.order.filledQuantity, '0.1');
    clock.advance(2 * MIN);
    assert.equal(ledger.expireOrders(), 1);
    const order = ledger.getOrder('acc-1', placed.order.orderId);
    assert.deepEqual([order?.status, order?.filledQuantity, order?.lockedAmount], ['EXPIRED', '0.1', '0']);
    assert.equal(ledger.getAccount('acc-1').balances.find((b) => b.asset === 'BTC')?.free, '0.1');
    assertInvariants(ledger, db);
  });

  it('is never filled after its time, even if the price comes', () => {
    const { ledger, clock, db, source } = setup();
    const placed = ledger.placeOrder('acc-1', { ...limitOrder('gtd-0003', 'BUY', '0.01', '59000'), expiresAt: clock.now() + MIN });
    clock.advance(MIN);
    moveTo(source, '58000.00', '58000.50'); // now marketable
    ledger.matchOpenOrders();
    assert.equal(ledger.getOrder('acc-1', placed.order.orderId)?.status, 'EXPIRED');
    assert.equal(ledger.getOrder('acc-1', placed.order.orderId)?.filledQuantity, '0');
    assertInvariants(ledger, db);
  });

  it('validation: 1 minute to 90 days, LIMIT only, part of the idempotency key', () => {
    const { ledger, clock } = setup();
    expectAppError(() => ledger.placeOrder('acc-1', { ...limitOrder('gtd-0004', 'BUY', '0.01', '59000'), expiresAt: clock.now() + 1000 }), 'INVALID_REQUEST');
    expectAppError(() => ledger.placeOrder('acc-1', { ...limitOrder('gtd-0005', 'BUY', '0.01', '59000'), expiresAt: clock.now() + 91 * 86_400_000 }), 'INVALID_REQUEST');
    const at = clock.now() + 10 * MIN;
    ledger.placeOrder('acc-1', { ...limitOrder('gtd-0006', 'BUY', '0.01', '59000'), expiresAt: at });
    assert.equal(ledger.placeOrder('acc-1', { ...limitOrder('gtd-0006', 'BUY', '0.01', '59000'), expiresAt: at }).replayed, true);
    expectAppError(() => ledger.placeOrder('acc-1', { ...limitOrder('gtd-0006', 'BUY', '0.01', '59000'), expiresAt: at + MIN }), 'IDEMPOTENCY_CONFLICT');
    // Without expiresAt the order is good till cancelled.
    assert.equal(ledger.placeOrder('acc-1', limitOrder('gtd-0007', 'BUY', '0.01', '59000')).order.expiresAt ?? null, null);
    // The HTTP parser.
    const base = { clientOrderId: 'gtd-http-01', side: 'BUY', quantity: '0.01' };
    assert.equal(parsePlaceOrder({ ...base, type: 'LIMIT', limitPrice: '59000', expiresAt: at }).expiresAt, at);
    assert.throws(() => parsePlaceOrder({ ...base, expiresAt: at }), /only used by LIMIT/);
    assert.throws(() => parsePlaceOrder({ ...base, type: 'LIMIT', limitPrice: '59000', expiresAt: '2026-12-01' }), /milliseconds/);
    assert.throws(() => parsePlaceOrder({ ...base, type: 'LIMIT', limitPrice: '59000', expiresAt: 1.5 }), /milliseconds/);
  });

  it('the sweep uses its index', () => {
    const { db } = setup();
    const plan = db.all<{ detail: string }>('EXPLAIN QUERY PLAN SELECT user_id, order_id FROM demo_orders INDEXED BY demo_orders_expire WHERE is_open = 1 AND expire_at IS NOT NULL AND expire_at <= ? ORDER BY expire_at ASC LIMIT 500', 0);
    assert.ok(plan.some((p) => p.detail.includes('demo_orders_expire')), JSON.stringify(plan));
  });
});
