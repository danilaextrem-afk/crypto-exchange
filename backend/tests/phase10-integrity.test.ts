/**
 * Phase 10: accounting integrity check on a real database filled by real orders over HTTP,
 * then deliberately corrupted: every kind of damage must be reported, the clean state must pass.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import { checkIntegrity } from '../src/ops/integrity.ts';
import type { Stack } from './e2e-support.ts';
import { http, jsonPost, register, startStack, waitLive } from './e2e-support.ts';

const OPS = 'full-ops-token-for-tests-only-0123456789abcdef';
const READ = 'read-ops-token-for-tests-only-0123456789abcdef';
let fake: FakeBybitServer;
let stack: Stack;

before(async () => {
  fake = new FakeBybitServer({ deltaIntervalMs: 50 });
  stack = await startStack(await fake.start(), { OPS_TOKEN: OPS, OPS_READONLY_TOKEN: READ, SERVER_SECRET: 's'.repeat(40) });
  await waitLive(stack);
});
after(async () => {
  await stack.app.stop();
  await fake.stop();
});

const body = (id: string, side: 'BUY' | 'SELL', type: 'LIMIT' | 'MARKET', quantity: string, limitPrice?: string) => ({ clientOrderId: id, symbol: 'BTCUSDT', side, type, quantity, ...(limitPrice !== undefined ? { limitPrice } : {}) });
const checks = (): string[] => checkIntegrity(stack.app.db).violations.map((v) => v.check);

describe('Phase 10: accounting integrity', () => {
  let userId = '';
  it('a database with market fills, a waiting limit order, a cancel and a partial history is consistent', async () => {
    const user = await register(stack);
    assert.equal((await http(stack, '/v1/demo/orders', jsonPost(body('int-buy-0001', 'BUY', 'MARKET', '0.01'), user.auth))).status, 201);
    assert.equal((await http(stack, '/v1/demo/orders', jsonPost(body('int-sell-001', 'SELL', 'MARKET', '0.004'), user.auth))).status, 201);
    const waiting = await http(stack, '/v1/demo/orders', jsonPost(body('int-lim-0001', 'BUY', 'LIMIT', '0.001', '50000'), user.auth));
    assert.equal(waiting.status, 201);
    const second = await http(stack, '/v1/demo/orders', jsonPost(body('int-lim-0002', 'SELL', 'LIMIT', '0.002', '70000'), user.auth));
    assert.equal((await http(stack, `/v1/demo/orders/${second.body.data.order.orderId}/cancel`, { method: 'POST', headers: user.auth })).status, 200);
    const report = checkIntegrity(stack.app.db);
    assert.deepEqual(report.violations, []);
    assert.ok(report.ok && report.checkedAccounts >= 1);
    userId = stack.app.db.get<{ id: string }>('SELECT id FROM users WHERE email = ?', user.email)?.id ?? '';
    assert.ok(userId.length > 0);
  });

  it('a replayed order does not break the books', async () => {
    const user = await register(stack);
    const first = await http(stack, '/v1/demo/orders', jsonPost(body('int-replay-1', 'BUY', 'MARKET', '0.01'), user.auth));
    const again = await http(stack, '/v1/demo/orders', jsonPost(body('int-replay-1', 'BUY', 'MARKET', '0.01'), user.auth));
    assert.equal(first.body.data.order.orderId, again.body.data.order.orderId);
    assert.deepEqual(checks(), []);
    assert.equal(stack.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM demo_orders WHERE client_order_id = 'int-replay-1'")?.n, 1);
  });

  it('money created from nothing (balance raised without a ledger entry) is reported', () => {
    const db = stack.app.db;
    db.run("UPDATE demo_balances SET amount = '99999' WHERE user_id = ? AND asset = 'USDT'", userId);
    assert.ok(checks().includes('ledger_vs_balance'));
    db.run("UPDATE demo_balances SET amount = (SELECT COALESCE(SUM(CAST(amount AS REAL)),0) FROM demo_ledger WHERE user_id = ? AND asset = 'USDT') WHERE user_id = ? AND asset = 'USDT'", userId, userId);
  });

  it('a lost reservation and a negative balance are reported', () => {
    const db = stack.app.db;
    const before_ = db.get<{ amount: string; locked: string }>("SELECT amount, locked FROM demo_balances WHERE user_id = ? AND asset = 'USDT'", userId);
    assert.ok(before_ !== undefined);
    db.run("UPDATE demo_balances SET locked = '0' WHERE user_id = ? AND asset = 'USDT'", userId);
    assert.ok(checks().includes('locked_vs_orders'));
    db.run("UPDATE demo_balances SET locked = '-1' WHERE user_id = ? AND asset = 'USDT'", userId);
    assert.ok(checks().includes('negative_locked'));
    db.run("UPDATE demo_balances SET amount = '-5' WHERE user_id = ? AND asset = 'USDT'", userId);
    assert.ok(checks().includes('negative_balance'));
    db.run("UPDATE demo_balances SET amount = ?, locked = ? WHERE user_id = ? AND asset = 'USDT'", before_.amount, before_.locked, userId);
    assert.deepEqual(checks(), [], 'restoring the numbers makes the books consistent again');
  });

  it('garbage amounts and an open order with a final status are reported; the report holds no e-mail', () => {
    const db = stack.app.db;
    db.run("UPDATE demo_ledger SET amount = 'abc' WHERE seq = (SELECT MIN(seq) FROM demo_ledger WHERE user_id = ?)", userId);
    const report = checkIntegrity(db);
    assert.ok(report.violations.some((v) => v.check === 'decimal_format'));
    assert.ok(!JSON.stringify(report).includes('@'));
    db.run("UPDATE demo_ledger SET amount = '10000' WHERE seq = (SELECT MIN(seq) FROM demo_ledger WHERE user_id = ?)", userId);
    db.run("UPDATE demo_orders SET status = 'FILLED' WHERE user_id = ? AND is_open = 1", userId);
    assert.ok(checks().includes('open_but_final'));
    db.run("UPDATE demo_orders SET status = 'NEW' WHERE user_id = ? AND is_open = 1", userId);
  });

  it('over HTTP: read-only operator token is enough, no token / a user token is refused', async () => {
    assert.equal((await http(stack, '/v1/ops/integrity')).status, 401);
    const user = await register(stack);
    assert.ok([401, 403].includes((await http(stack, '/v1/ops/integrity', { headers: user.auth })).status));
    const res = await http(stack, '/v1/ops/integrity', { headers: { authorization: `Bearer ${READ}` } });
    assert.equal(res.status, 200);
    assert.equal(typeof res.body.data.ok, 'boolean');
  });
});
