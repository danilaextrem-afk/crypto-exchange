/** Futures simulator over HTTP on the real stack: auth, validation, flag, IDOR, idempotency, double submit. */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import { Decimal } from '../src/common/decimal.ts';
import type { Stack, TestUser } from './e2e-support.ts';
import { http, jsonPost, register, startStack, waitLive } from './e2e-support.ts';

let bybit: FakeBybitServer;
let stack: Stack;
before(async () => {
  bybit = new FakeBybitServer({ deltaIntervalMs: 100 });
  stack = await startStack(await bybit.start());
  await waitLive(stack);
});
after(async () => {
  await stack.app.stop();
  await bybit.stop();
});

let n = 0;
const key = (p: string) => `${p}-${Date.now()}-${++n}`;
const openBody = (extra: Record<string, unknown> = {}) => ({ clientRequestId: key('fo'), symbol: 'BTCUSDT', side: 'LONG', leverage: 5, margin: '200', ...extra });
const openPos = (user: TestUser, body: Record<string, unknown> = openBody()) => http(stack, '/v1/futures/positions', jsonPost(body, user.auth));
const free = async (user: TestUser) => Decimal.parse((await http(stack, '/v1/demo/account', { headers: user.auth })).body.data.balances.find((b: { asset: string }) => b.asset === 'USDT').free);

describe('futures API', () => {
  it('requires a session', async () => {
    for (const path of ['/v1/futures/limits', '/v1/futures/positions', '/v1/futures/history', '/v1/futures/preview?side=LONG&leverage=2&margin=100']) {
      assert.equal((await http(stack, path)).status, 401, path);
    }
    assert.equal((await http(stack, '/v1/futures/positions', jsonPost(openBody()))).status, 401);
  });

  it('limits, preview, open, list, partial close, close, history', async () => {
    const user = await register(stack);
    const limits = await http(stack, '/v1/futures/limits', { headers: user.auth });
    assert.deepEqual([limits.status, limits.body.mode, limits.body.data.maxLeverage, limits.body.data.minLeverage], [200, 'DEMO', 20, 1]);
    const pv = await http(stack, '/v1/futures/preview?symbol=BTCUSDT&side=SHORT&leverage=4&margin=250', { headers: user.auth });
    assert.equal(pv.status, 200, JSON.stringify(pv.body));
    assert.equal(pv.body.data.enoughFunds, true);

    const before = await free(user);
    const opened = await openPos(user, openBody({ margin: '400', leverage: 10 }));
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    const pos = opened.body.data.position;
    assert.deepEqual([pos.status, pos.side, pos.leverage, opened.body.data.replayed], ['OPEN', 'LONG', 10, false]);
    assert.equal((await free(user)).toString(), before.sub(Decimal.parse(pos.margin)).sub(Decimal.parse(opened.body.data.fee)).toString());

    const list = await http(stack, '/v1/futures/positions', { headers: user.auth });
    assert.deepEqual(list.body.data.items.map((p: { positionId: string }) => p.positionId), [pos.positionId]);
    assert.equal((await http(stack, `/v1/futures/positions/${pos.positionId}`, { headers: user.auth })).body.data.position.positionId, pos.positionId);

    const qty = Decimal.parse(pos.quantity);
    const partQty = qty.div(Decimal.fromInt(2), 6, 'floor').toString();
    const part = await http(stack, `/v1/futures/positions/${pos.positionId}/close`, jsonPost({ clientRequestId: key('fc'), quantity: partQty }, user.auth));
    assert.equal(part.status, 201, JSON.stringify(part.body));
    assert.equal(part.body.data.position.status, 'OPEN');
    const full = await http(stack, `/v1/futures/positions/${pos.positionId}/close`, jsonPost({ clientRequestId: key('fc') }, user.auth));
    assert.deepEqual([full.status, full.body.data.position.status], [201, 'CLOSED']);

    const history = await http(stack, '/v1/futures/history?limit=10', { headers: user.auth });
    assert.deepEqual([history.body.data.items.length, history.body.data.items[0].status, history.body.data.nextCursor], [1, 'CLOSED', null]);
    assert.equal((await http(stack, '/v1/futures/positions', { headers: user.auth })).body.data.items.length, 0);
  });

  it('rejects bad input with the existing error shape', async () => {
    const user = await register(stack);
    const bad = async (body: Record<string, unknown>, code: string, status = 400) => {
      const r = await openPos(user, body);
      assert.deepEqual([r.status, r.body.error.code], [status, code], JSON.stringify(body));
    };
    await bad(openBody({ leverage: 21 }), 'INVALID_REQUEST');
    await bad(openBody({ leverage: 0 }), 'INVALID_REQUEST');
    await bad(openBody({ margin: 200 }), 'INVALID_REQUEST');
    await bad(openBody({ margin: '-1' }), 'INVALID_REQUEST');
    await bad(openBody({ side: 'BUY' }), 'INVALID_REQUEST');
    await bad(openBody({ clientRequestId: 'x' }), 'INVALID_REQUEST');
    await bad(openBody({ extra: 1 }), 'INVALID_REQUEST');
    await bad(openBody({ symbol: 'NOPEUSDT' }), 'UNKNOWN_SYMBOL');
    await bad(openBody({ margin: '99999', leverage: 1 }), 'INSUFFICIENT_FUNDS', 409);
    assert.equal((await http(stack, '/v1/futures/positions/fut_pos_nope1234/close', jsonPost({ clientRequestId: key('fc') }, user.auth))).status, 404);
    assert.equal((await http(stack, '/v1/futures/positions/not-an-id/close', jsonPost({ clientRequestId: key('fc') }, user.auth))).status, 404);
    assert.equal((await http(stack, '/v1/futures/preview?side=LONG&leverage=99&margin=10', { headers: user.auth })).status, 400);
  });

  it('IDOR: another user can neither see, read nor close a position — always 404', async () => {
    const owner = await register(stack);
    const intruder = await register(stack);
    const opened = await openPos(owner);
    const id = opened.body.data.position.positionId as string;
    assert.equal((await http(stack, `/v1/futures/positions/${id}`, { headers: intruder.auth })).status, 404);
    const closeTry = await http(stack, `/v1/futures/positions/${id}/close`, jsonPost({ clientRequestId: key('fc') }, intruder.auth));
    assert.deepEqual([closeTry.status, closeTry.body.error.code], [404, 'NOT_FOUND']);
    assert.deepEqual((await http(stack, '/v1/futures/positions', { headers: intruder.auth })).body.data.items, []);
    assert.deepEqual((await http(stack, '/v1/futures/history', { headers: intruder.auth })).body.data.items, []);
    assert.equal((await http(stack, `/v1/futures/positions/${id}`, { headers: owner.auth })).body.data.position.status, 'OPEN');
  });

  it('idempotent replay returns the first result and does not charge twice', async () => {
    const user = await register(stack);
    const body = openBody();
    const first = await openPos(user, body);
    const afterFirst = await free(user);
    const second = await openPos(user, body);
    assert.deepEqual([first.status, second.status, second.body.data.replayed, second.body.data.position.positionId], [201, 200, true, first.body.data.position.positionId]);
    assert.equal((await free(user)).toString(), afterFirst.toString());
    assert.equal((await openPos(user, { ...body, margin: '201' })).body.error.code, 'IDEMPOTENCY_CONFLICT');
  });

  it('double submit in parallel opens one position and charges once', async () => {
    const user = await register(stack);
    const start = await free(user);
    const body = openBody({ margin: '300', leverage: 3 });
    const results = await Promise.all([openPos(user, body), openPos(user, body), openPos(user, body)]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 200, 201]);
    assert.equal(new Set(results.map((r) => r.body.data.position.positionId)).size, 1);
    const pos = results.find((r) => r.status === 201)?.body.data;
    assert.equal(start.sub(await free(user)).toString(), Decimal.parse(pos.position.margin).add(Decimal.parse(pos.fee)).toString());
    // Parallel closes with one key close once.
    const id = pos.position.positionId as string;
    const closeBody = { clientRequestId: key('fc') };
    const closes = await Promise.all([1, 2].map(() => http(stack, `/v1/futures/positions/${id}/close`, jsonPost(closeBody, user.auth))));
    assert.deepEqual(closes.map((r) => r.status).sort(), [200, 201]);
    assert.equal(closes[0]?.body.data.net, closes[1]?.body.data.net);
  });

  it('the books still balance after the sequence', async () => {
    const report = stack.app.reconciliation.run({ users: 'all' });
    assert.equal(report.ok, true, JSON.stringify(report.assets.filter((a) => !a.ok)));
  });

  it('flag off blocks only opening: own positions, history and closing (reduce-only) keep working', async () => {
    const user = await register(stack);
    const opened = await openPos(user);
    const id = opened.body.data.position.positionId as string;
    stack.app.flags.set('futures', false, 'test');
    try {
      const blocked = [
        http(stack, '/v1/futures/preview?side=LONG&leverage=2&margin=100', { headers: user.auth }),
        openPos(user),
      ];
      for (const r of await Promise.all(blocked)) assert.deepEqual([r.status, r.body.error.code], [403, 'FEATURE_DISABLED']);
      assert.equal((await http(stack, '/v1/config')).body.data.features.futures, false);
      assert.equal((await http(stack, '/v1/futures/positions', { headers: user.auth })).body.data.items.length, 1);
      assert.equal((await http(stack, '/v1/futures/history', { headers: user.auth })).status, 200);
      assert.equal((await http(stack, '/v1/futures/limits', { headers: user.auth })).status, 200);
      const closed = await http(stack, `/v1/futures/positions/${id}/close`, jsonPost({ clientRequestId: key('fc') }, user.auth));
      assert.deepEqual([closed.status, closed.body.data.position.status], [201, 'CLOSED']);
    } finally {
      stack.app.flags.set('futures', true, 'test');
    }
    assert.equal((await http(stack, '/v1/config')).body.data.features.futures, true);
    assert.equal((await openPos(user)).status, 201);
  });
});
