import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ManualClock } from '../src/common/clock.ts';
import { openDatabase } from '../src/db/database.ts';
import { SPOT_PENDING_LIMITS, SpotCommandConflict, SpotCommandQueue, SpotQueueFull } from '../src/exchange/spot-command-queue.ts';
import { http, jsonPost, register, startStack } from './e2e-support.ts';

const market = { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', tickSize: '0.01', quantityStep: '0.001', minNotional: '1' };
const order = { kind: 'place', side: 'BUY', symbol: market.symbol, quantity: '0.1', limitPrice: '100', tif: 'GTC' } as const;
const cancel = { kind: 'cancel', symbol: market.symbol, orderId: '1' } as const;
const limits = SPOT_PENDING_LIMITS;

test('bounded admission persists across restart with per-market capacity and cancellation reserve', () => {
  const directory = mkdtempSync(join(tmpdir(), 'veltrix-queue-limit-'));
  const path = join(directory, 'queue.sqlite');
  let db = openDatabase(path);
  try {
    let queue = new SpotCommandQueue(db);
    const accepted = queue.enqueue('alice', 'first', order, true);
    for (let i = 1; i < limits.market; i++) {
      queue.enqueue('maker-' + Math.floor(i / limits.account), 'order-' + i, order, true);
    }
    db.close();
    db = openDatabase(path);
    queue = new SpotCommandQueue(db);
    assert.throws(() => queue.enqueue('new-account', 'retry', order, true), { name: 'SpotQueueFull', scope: 'market' });
    assert.deepEqual(queue.enqueue('alice', 'first', order, true), { ...accepted, replayed: true });
    assert.throws(() => queue.enqueue('alice', 'first', { ...order, quantity: '0.2' }, true), SpotCommandConflict);
    assert.equal(queue.enqueue('alice', 'other-market', { ...order, symbol: 'ETHUSDT' }, true).state, 'PENDING');
    for (let i = limits.market; i < limits.marketWithCancelReserve; i++) {
      queue.enqueue('canceller-' + Math.floor(i / limits.accountWithCancelReserve), 'cancel-' + i, cancel, true);
    }
    assert.throws(() => queue.enqueue('new-account', 'cancel-overflow', cancel, true), { name: 'SpotQueueFull', scope: 'market' });
    assert.equal(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM exchange_spot_commands WHERE symbol = ?', market.symbol)?.n, limits.marketWithCancelReserve);
    for (let i = limits.market; i <= limits.marketWithCancelReserve; i++) {
      assert.notEqual(queue.processNext(market.symbol, () => ({ result: 'done', events: [] })), null);
    }
    assert.equal(queue.enqueue('new-account', 'retry', order, true).state, 'PENDING');
    assert.equal(queue.enqueue('alice', 'first', order, true).result, 'done');
    assert.deepEqual(queue.readEvents(market.symbol, '0'), []);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('account admission at HTTP boundary refuses fresh commands, but preserves replay and cancellation reserve', async (t) => {
  const clock = new ManualClock();
  const stack = await startStack('ws://127.0.0.1:1', { MARKET_DATA_MODE: 'simulated' }, undefined, { clock, sandboxSpot: market });
  t.after(() => stack.app.stop());
  const user = await register(stack);
  const other = await register(stack);
  const queue = new SpotCommandQueue(stack.app.db, () => clock.now());
  for (let i = 0; i < limits.account; i++) queue.enqueue(user.userId, 'queued-' + i, order, true);
  const orders = '/v1/exchange/spot/orders';
  const place = (key: string, who = user, quantity = '0.1') => http(stack, orders, jsonPost({
    clientRequestId: key, type: 'LIMIT', symbol: order.symbol, side: order.side, quantity, limitPrice: order.limitPrice, timeInForce: order.tif,
  }, who.auth));
  const denied = await place('try-again');
  assert.equal(denied.status, 429);
  assert.equal(denied.body.error.code, 'RATE_LIMITED');
  assert.equal(denied.body.error.details.scope, 'account');
  assert.equal(denied.body.error.details.retryAfterMs, 1000);
  const replay = await place('queued-0');
  assert.equal(replay.status, 202);
  assert.equal(replay.body.data.replayed, true);
  assert.equal((await place('queued-0', user, '0.2')).status, 409);
  assert.equal((await place('other', other)).status, 202);

  const cancellation = await http(stack, orders + '/1/cancel', jsonPost({ clientRequestId: 'cancel-reserve' }, user.auth));
  assert.equal(cancellation.status, 202);
  for (let i = limits.account + 1; i < limits.accountWithCancelReserve; i++) {
    queue.enqueue(user.userId, 'cancel-' + i, cancel, true);
  }
  assert.throws(() => queue.enqueue(user.userId, 'full-cancel', cancel, true), SpotQueueFull);
  assert.equal(stack.app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM exchange_spot_commands WHERE account_id = ?', user.userId)?.n, limits.accountWithCancelReserve);
  clock.advance(200);
  const accepted = await place('try-again');
  assert.equal(accepted.status, 202);
  assert.equal(accepted.body.data.replayed, false);
});

test('multiple configured markets share account admission and cancellation reserve', async (t) => {
  const clock = new ManualClock();
  const eth = { ...market, symbol: 'ETHUSDT', base: 'ETH' };
  const stack = await startStack('ws://127.0.0.1:1', { MARKET_DATA_MODE: 'simulated' }, undefined, { clock, sandboxSpot: [market, eth] });
  t.after(() => stack.app.stop());
  const user = await register(stack);
  const queue = new SpotCommandQueue(stack.app.db, () => clock.now());
  const orders = '/v1/exchange/spot/orders';
  for (let i = 0; i < limits.account; i++) {
    queue.enqueue(user.userId, 'multi-' + i, { ...order, symbol: i % 2 ? eth.symbol : market.symbol }, true);
  }
  const place = (key: string) => http(stack, orders, jsonPost({
    clientRequestId: key, type: 'LIMIT', symbol: eth.symbol, side: order.side, quantity: order.quantity,
    limitPrice: order.limitPrice, timeInForce: order.tif,
  }, user.auth));
  assert.equal((await place('fresh')).body.error.details.scope, 'account');
  assert.equal((await place('multi-1')).body.data.replayed, true);
  const cancelResult = await http(stack, orders + '/2/cancel', jsonPost({ clientRequestId: 'cancel-eth' }, user.auth));
  assert.equal(cancelResult.status, 202);
  for (let i = limits.account + 1; i < limits.accountWithCancelReserve; i++) {
    queue.enqueue(user.userId, 'reserve-' + i, { ...cancel, symbol: i % 2 ? eth.symbol : market.symbol }, true);
  }
  assert.equal((await http(stack, orders + '/2/cancel', jsonPost({ clientRequestId: 'cancel-full' }, user.auth))).status, 429);
});
