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

describe('futures stop loss / take profit API', () => {
  const protectUrl = (id: string) => `/v1/futures/positions/${id}/protection`;
  /** Whole-number prices around the mark: far from the liquidation price of a 5x position (~20 %), safe on any tick grid. */
  const around = (mark: string, factor: number) => Decimal.parse(Math.round(Number(mark) * factor).toString()).toString();

  it('open with levels, change, remove; bad values are 400 with their own codes', async () => {
    const user = await register(stack);
    const probe = (await openPos(user)).body.data.position;
    const mark = probe.markPrice as string;
    const stopLoss = around(mark, 0.99);
    const takeProfit = around(mark, 1.02);
    const opened = await openPos(user, openBody({ stopLoss, takeProfit }));
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    const pos = opened.body.data.position;
    assert.deepEqual([pos.stopLoss, pos.takeProfit], [stopLoss, takeProfit]);
    assert.ok(Decimal.parse(pos.stopLossPnl).isNegative() && Decimal.parse(pos.takeProfitPnl).isPositive());

    const bad = async (body: Record<string, unknown>, code: string, status = 400) => {
      const r = await http(stack, protectUrl(pos.positionId), jsonPost({ clientRequestId: key('fp'), ...body }, user.auth));
      assert.deepEqual([r.status, r.body.error?.code], [status, code], JSON.stringify(body));
    };
    await bad({ stopLoss: around(mark, 1.01) }, 'INVALID_STOP_LOSS'); // above the mark of a LONG
    await bad({ stopLoss: around(mark, 0.5) }, 'INVALID_STOP_LOSS'); // beyond the liquidation price
    await bad({ takeProfit: around(mark, 0.98) }, 'INVALID_TAKE_PROFIT');
    await bad({ stopLoss: 'NaN' }, 'INVALID_STOP_LOSS');
    await bad({ stopLoss: '-1' }, 'INVALID_STOP_LOSS');
    await bad({ stopLoss: '0' }, 'INVALID_STOP_LOSS');
    await bad({ stopLoss: 58000 }, 'INVALID_STOP_LOSS'); // a JSON number, not a decimal string
    await bad({ stopLoss: `${stopLoss}.123456789` }, 'INVALID_STOP_LOSS'); // too many decimals
    await bad({}, 'INVALID_REQUEST');
    await bad({ other: 1, stopLoss }, 'INVALID_REQUEST');
    await bad({ clientRequestId: 'x', stopLoss }, 'INVALID_REQUEST');
    assert.equal((await openPos(user, openBody({ stopLoss: around(mark, 1.01) }))).body.error.code, 'INVALID_STOP_LOSS');
    assert.equal((await openPos(user, openBody({ takeProfit: 'abc' }))).body.error.code, 'INVALID_TAKE_PROFIT');
    assert.equal((await http(stack, `/v1/futures/preview?side=LONG&leverage=5&margin=200&stopLoss=${around(mark, 1.05)}`, { headers: user.auth })).body.error.code, 'INVALID_STOP_LOSS');
    const preview = await http(stack, `/v1/futures/preview?side=LONG&leverage=5&margin=200&stopLoss=${stopLoss}&takeProfit=${takeProfit}`, { headers: user.auth });
    assert.deepEqual([preview.status, preview.body.data.stopLoss, preview.body.data.takeProfit], [200, stopLoss, takeProfit]);
    assert.ok(Decimal.parse(preview.body.data.stopLossPnl).isNegative());

    const changed = await http(stack, protectUrl(pos.positionId), jsonPost({ clientRequestId: key('fp'), stopLoss: around(mark, 0.985), takeProfit: null }, user.auth));
    assert.equal(changed.status, 201, JSON.stringify(changed.body));
    assert.deepEqual([changed.body.data.position.stopLoss, changed.body.data.position.takeProfit, changed.body.data.replayed], [around(mark, 0.985), null, false]);
    const listed = (await http(stack, '/v1/futures/positions', { headers: user.auth })).body.data.items.find((p: { positionId: string }) => p.positionId === pos.positionId);
    assert.deepEqual([listed.stopLoss, listed.takeProfit], [around(mark, 0.985), null]);
    const removed = await http(stack, protectUrl(pos.positionId), jsonPost({ clientRequestId: key('fp'), stopLoss: null }, user.auth));
    assert.deepEqual([removed.status, removed.body.data.position.stopLoss], [201, null]);
  });

  it('requires a session; the id must look like a position id', async () => {
    assert.equal((await http(stack, protectUrl('fut_pos_abcdefgh'), jsonPost({ clientRequestId: key('fp'), stopLoss: '1' }))).status, 401);
    const user = await register(stack);
    assert.equal((await http(stack, protectUrl('not-an-id'), jsonPost({ clientRequestId: key('fp'), stopLoss: '1' }, user.auth))).status, 404);
  });

  it('IDOR: another user can neither set nor remove the levels of a position — 404, nothing changes', async () => {
    const owner = await register(stack);
    const intruder = await register(stack);
    const pos = (await openPos(owner)).body.data.position;
    const stopLoss = around(pos.markPrice, 0.99);
    for (const body of [{ stopLoss }, { stopLoss: null }, { takeProfit: around(pos.markPrice, 1.02) }]) {
      const r = await http(stack, protectUrl(pos.positionId), jsonPost({ clientRequestId: key('fp'), ...body }, intruder.auth));
      assert.deepEqual([r.status, r.body.error.code], [404, 'NOT_FOUND']);
    }
    const mine = (await http(stack, `/v1/futures/positions/${pos.positionId}`, { headers: owner.auth })).body.data.position;
    assert.deepEqual([mine.stopLoss, mine.takeProfit], [null, null]);
    // The owner's key cannot be replayed by someone else either: keys are per user.
    const k = key('fp');
    const ok = await http(stack, protectUrl(pos.positionId), jsonPost({ clientRequestId: k, stopLoss }, owner.auth));
    assert.equal(ok.status, 201);
    const stolen = await http(stack, protectUrl(pos.positionId), jsonPost({ clientRequestId: k, stopLoss }, intruder.auth));
    assert.equal(stolen.status, 404);
  });

  it('idempotency: replay returns the first result with 200; other parameters under one key are 409; parallel submits apply once', async () => {
    const user = await register(stack);
    const pos = (await openPos(user)).body.data.position;
    const a = around(pos.markPrice, 0.99);
    const k = key('fp');
    const first = await http(stack, protectUrl(pos.positionId), jsonPost({ clientRequestId: k, stopLoss: a }, user.auth));
    const again = await http(stack, protectUrl(pos.positionId), jsonPost({ clientRequestId: k, stopLoss: a }, user.auth));
    assert.deepEqual([first.status, again.status, again.body.data.replayed], [201, 200, true]);
    const conflict = await http(stack, protectUrl(pos.positionId), jsonPost({ clientRequestId: k, stopLoss: around(pos.markPrice, 0.98) }, user.auth));
    assert.deepEqual([conflict.status, conflict.body.error.code], [409, 'IDEMPOTENCY_CONFLICT']);
    const pk = key('fp');
    const parallel = await Promise.all([1, 2, 3].map(() => http(stack, protectUrl(pos.positionId), jsonPost({ clientRequestId: pk, takeProfit: around(pos.markPrice, 1.03) }, user.auth))));
    assert.deepEqual(parallel.map((r) => r.status).sort(), [200, 200, 201]);
  });

  it('flag off: setting / changing / removing levels on an existing position stays allowed, opening (with or without levels) stays blocked', async () => {
    const user = await register(stack);
    const pos = (await openPos(user)).body.data.position;
    const mark = pos.markPrice as string;
    stack.app.flags.set('futures', false, 'test');
    try {
      const set = await http(stack, protectUrl(pos.positionId), jsonPost({ clientRequestId: key('fp'), stopLoss: around(mark, 0.99), takeProfit: around(mark, 1.02) }, user.auth));
      assert.deepEqual([set.status, set.body.data.position.stopLoss === around(mark, 0.99)], [201, true]);
      const removed = await http(stack, protectUrl(pos.positionId), jsonPost({ clientRequestId: key('fp'), takeProfit: null }, user.auth));
      assert.deepEqual([removed.status, removed.body.data.position.takeProfit], [201, null]);
      for (const r of [await openPos(user), await openPos(user, openBody({ stopLoss: around(mark, 0.99) }))]) assert.deepEqual([r.status, r.body.error.code], [403, 'FEATURE_DISABLED']);
    } finally {
      stack.app.flags.set('futures', true, 'test');
    }
  });

  it('a stop loss close by the checker shows in the history with its reason, notifies the user, writes an audit event; the books balance', async () => {
    const user = await register(stack);
    const pos = (await openPos(user)).body.data.position;
    const mark = Decimal.parse(pos.markPrice);
    const stopLoss = around(pos.markPrice, 0.99);
    const set = await http(stack, protectUrl(pos.positionId), jsonPost({ clientRequestId: key('fp'), stopLoss }, user.auth));
    assert.equal(set.status, 201);
    // Pull the stop up to the live price behind the API (a direct row edit stands in for a market move): the next check fires.
    stack.app.db.run("UPDATE futures_positions SET stop_loss = ?, stop_wake = ? WHERE position_id = ?", mark.add(Decimal.parse('100000')).toString(), Number(mark.toString()) + 100000, pos.positionId);
    const counts = stack.app.futures.checkTriggers();
    assert.equal(counts.stopLoss >= 1, true);
    const history = (await http(stack, '/v1/futures/history', { headers: user.auth })).body.data.items;
    assert.deepEqual([history[0].positionId, history[0].status, history[0].closeReason], [pos.positionId, 'CLOSED', 'STOP_LOSS']);
    const notes = await http(stack, '/v1/notifications', { headers: user.auth });
    assert.ok(JSON.stringify(notes.body).includes('стоп-лосс'), JSON.stringify(notes.body).slice(0, 300));
    assert.ok(stack.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'futures.stop_loss'")!.n >= 1);
    const report = stack.app.reconciliation.run({ users: 'all' });
    assert.equal(report.ok, true, JSON.stringify(report.assets.filter((a) => !a.ok)));
  });
});
