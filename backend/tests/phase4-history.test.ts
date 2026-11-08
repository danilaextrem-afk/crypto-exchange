/**
 * Phase 4: value history of the DEMO account. Real server, real SQLite, local Bybit imitation.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import type { Stack } from './e2e-support.ts';
import { http, jsonPost, register, startStack, waitLive } from './e2e-support.ts';

let fake: FakeBybitServer;
let stack: Stack;

before(async () => {
  fake = new FakeBybitServer({ deltaIntervalMs: 50 });
  stack = await startStack(await fake.start());
  await waitLive(stack);
});

after(async () => {
  await stack.app.stop();
  await fake.stop();
});

const day = (offset: number) => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);
const put = (userId: string, d: string, equity: string) =>
  stack.app.db.run('INSERT OR REPLACE INTO demo_equity_snapshots (user_id, day, equity, cash, positions_value, taken_at) VALUES (?, ?, ?, ?, ?, ?)', userId, d, equity, equity, '0', Date.now());

describe('Phase 4: DEMO account value history', () => {
  it('opening the portfolio records today\'s value once per day (overwritten later the same day)', async () => {
    const user = await register(stack);
    await http(stack, '/v1/portfolio', { headers: user.auth });
    await http(stack, '/v1/portfolio', { headers: user.auth });
    const rows = stack.app.db.all<{ day: string; equity: string }>('SELECT day, equity FROM demo_equity_snapshots WHERE user_id = ?', user.userId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.day, day(0));
    assert.equal(rows[0]?.equity, '10000');
    const res = await http(stack, '/v1/portfolio/history?days=7', { headers: user.auth });
    assert.equal(res.status, 200);
    assert.equal(res.body.mode, 'DEMO');
    assert.deepEqual(res.body.data.points.map((p: { day: string; equity: string }) => [p.day, p.equity]), [[day(0), '10000']]);
    assert.equal(res.body.data.changePercent, null, 'one point: no change');
  });

  it('oldest first, only the requested window, gaps stay gaps, change from first to last point', async () => {
    const user = await register(stack);
    put(user.userId, day(40), '9000');
    put(user.userId, day(6), '10000');
    put(user.userId, day(3), '10500');
    put(user.userId, day(1), '11000');
    const week = (await http(stack, '/v1/portfolio/history?days=7', { headers: user.auth })).body.data;
    assert.deepEqual(week.points.map((p: { day: string }) => p.day), [day(6), day(3), day(1)], 'days 5, 4, 2 are gaps, not invented');
    assert.equal(week.changePercent, '10');
    const quarter = (await http(stack, '/v1/portfolio/history?days=90', { headers: user.auth })).body.data;
    assert.equal(quarter.points[0].day, day(40));
    assert.equal(quarter.changePercent, '22.22');
  });

  it('a value is recorded only when every position has a live price', async () => {
    const user = await register(stack);
    assert.equal((await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: 'p4-hist-1', symbol: 'BTCUSDT', side: 'BUY', quantity: '0.01' }, user.auth))).status, 201);
    assert.equal(stack.app.portfolio.snapshot(user.userId), true, 'live prices: written');
    // Remove the live quote source for BTC: the value is unknown and nothing is written.
    const marks = stack.app.portfolio as unknown as { marks: { quoteFor: (a: string) => unknown } };
    const original = marks.marks.quoteFor;
    marks.marks.quoteFor = () => undefined;
    try {
      stack.app.db.run('DELETE FROM demo_equity_snapshots WHERE user_id = ?', user.userId);
      assert.equal(stack.app.portfolio.snapshot(user.userId), false);
      assert.equal(stack.app.db.all('SELECT * FROM demo_equity_snapshots WHERE user_id = ?', user.userId).length, 0);
    } finally {
      marks.marks.quoteFor = original;
    }
  });

  it('the hourly job covers every account; reset and account deletion erase the history', async () => {
    const a = await register(stack);
    const b = await register(stack);
    assert.ok(stack.app.portfolio.snapshotAll() >= 2);
    assert.equal(stack.app.db.all('SELECT * FROM demo_equity_snapshots WHERE user_id = ?', b.userId).length, 1);
    put(a.userId, day(2), '9999');
    assert.equal((await http(stack, '/v1/demo/account/reset', jsonPost({}, a.auth))).status, 200);
    assert.equal(stack.app.db.all('SELECT * FROM demo_equity_snapshots WHERE user_id = ?', a.userId).length, 0, 'reset starts the history over');
    assert.equal((await http(stack, '/v1/me/delete', jsonPost({ password: b.password }, b.auth))).status, 200);
    assert.equal(stack.app.db.all('SELECT * FROM demo_equity_snapshots WHERE user_id = ?', b.userId).length, 0, 'deleted with the account');
  });

  it('private, needs a session, only 7, 30 or 90 days', async () => {
    const a = await register(stack);
    const b = await register(stack);
    put(a.userId, day(1), '12345');
    assert.equal((await http(stack, '/v1/portfolio/history?days=30', { headers: b.auth })).body.data.points.length, 0);
    assert.equal((await http(stack, '/v1/portfolio/history')).status, 401);
    assert.equal((await http(stack, '/v1/portfolio/history?days=5', { headers: a.auth })).status, 400);
    assert.equal((await http(stack, '/v1/portfolio/history?days=1000', { headers: a.auth })).status, 400);
  });
});
