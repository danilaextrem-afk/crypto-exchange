import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../src/app.ts';
import { ManualClock } from '../src/common/clock.ts';
import { loadConfig } from '../src/config/config.ts';
import { SpotLedger } from '../src/exchange/spot-ledger.ts';
import { http, jsonPost, register, startStack, TEST_ENV } from './e2e-support.ts';
import type { TestUser } from './e2e-support.ts';

const instrument = { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', tickSize: '0.01', quantityStep: '0.001', minNotional: '1' };
const marketsPath = '/v1/exchange/markets';
const bookPath = marketsPath + '/BTCUSDT/book';
const ordersPath = '/v1/exchange/spot/orders';
const commandPath = (sequence: string) => '/v1/exchange/spot/commands/' + sequence;
const accountsPath = '/v1/exchange/accounts';

test('sandbox registers, matches and cancels via HTTP, with persistent commands and owner-only results', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'veltrix-spot-http-'));
  const env = { DATABASE_PATH: join(directory, 'sandbox.sqlite'), MARKET_DATA_MODE: 'simulated' };
  const clock = new ManualClock();
  const start = () => startStack('ws://127.0.0.1:1', env, undefined, { clock, sandboxSpot: instrument });
  let stack = await start();
  t.after(async () => {
    await stack.app.stop();
    rmSync(directory, { recursive: true, force: true });
  });

  const catalog = await http(stack, marketsPath);
  assert.equal(catalog.status, 200);
  assert.deepEqual(catalog.body, { ok: true, data: { items: [
    { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', tickSize: '0.01', qtyStep: '0.001', minQty: '0.001', minNotional: '1', makerFeePercent: '0.1', takerFeePercent: '0.2', state: 'AVAILABLE' },
  ] } });
  const empty = await http(stack, bookPath);
  assert.equal(empty.status, 200);
  assert.equal(empty.headers.get('cache-control'), 'no-store');
  assert.ok(Number.isSafeInteger(empty.body.data.serverTime) && empty.body.data.serverTime >= 0);
  assert.deepEqual(empty.body, { ok: true, data: {
    symbol: 'BTCUSDT', sequence: '0', bids: [], asks: [], serverTime: empty.body.data.serverTime,
  } });
  const unknown = await http(stack, marketsPath + '/ETHUSDT/book');
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.error.code, 'UNKNOWN_SYMBOL');
  const availability = await http(stack, '/v1/exchange/availability');
  assert.deepEqual(availability.body.data.capabilities.spot, { state: 'AVAILABLE', reason: null });
  assert.equal(availability.body.data.capabilities.withdrawals.state, 'CLOSED');
  assert.equal((await http(stack, ordersPath, jsonPost({}))).status, 401);
  assert.equal((await http(stack, accountsPath)).status, 401);

  const seller = await register(stack);
  const buyer = await register(stack);
  const place = (input: unknown, user: TestUser) => http(stack, ordersPath, jsonPost(input, user.auth));
  const command = (sequence: string, user: TestUser) => http(stack, commandPath(sequence), { headers: user.auth });
  const balances = async (user: TestUser) => {
    const response = await http(stack, accountsPath, { headers: user.auth });
    assert.equal(response.status, 200);
    return response.body.data.balances;
  };
  const balance = (asset: string, available: string, locked: string) => ({ account: 'spot', asset, available, locked });
  const sell = { type: 'LIMIT', symbol: 'BTCUSDT', side: 'SELL', limitPrice: '10', quantity: '0.6', timeInForce: 'GTC', clientRequestId: 'sell' };
  assert.deepEqual(await balances(seller), [balance('BTC', '1', '0'), balance('USDT', '10000', '0')]);
  assert.equal((await place({ ...sell, quantity: 0.6 }, seller)).status, 400);
  const submissions = await Promise.all([place(sell, seller), place({ ...sell, quantity: '0.60' }, seller)]);
  assert.ok(submissions.every((response) => response.status === 202));
  const orderId = submissions[0]!.body.data.sequence as string;
  assert.deepEqual(submissions.map((r) => r.body.data.sequence), [orderId, orderId]);
  assert.deepEqual(submissions.map((r) => r.body.data.replayed).sort(), [false, true]);
  assert.equal((await place({ ...sell, quantity: '0.5' }, seller)).status, 409);
  assert.equal((await command(orderId, buyer)).status, 404);
  assert.deepEqual((await command(orderId, seller)).body.data, { sequence: orderId, state: 'PENDING', result: null });
  assert.equal((await http(stack, bookPath)).body.data.sequence, '0');

  await stack.app.stop();
  stack = await start();
  assert.equal((await command(orderId, seller)).body.data.state, 'PENDING');
  clock.advance(100);
  const restored = await http(stack, bookPath);
  assert.equal(restored.status, 200);
  assert.deepEqual(restored.body, { ok: true, data: {
    symbol: 'BTCUSDT', sequence: '1', bids: [], asks: [{ price: '10', quantity: '0.6' }], serverTime: clock.now(),
  } });
  assert.equal((await place(sell, seller)).status, 200);
  assert.equal((await http(stack, '/v1/me/delete', jsonPost({ password: seller.password }, seller.auth))).status, 409);

  const cancel = (user: TestUser, clientRequestId: string) => http(stack, `${ordersPath}/${orderId}/cancel`, jsonPost({ clientRequestId }, user.auth));
  const foreignCancel = await cancel(buyer, 'foreign-cancel');
  assert.equal(foreignCancel.status, 202);
  const buy = await place({ ...sell, clientRequestId: 'buy', side: 'BUY', quantity: '0.2', limitPrice: '12' }, buyer);
  assert.equal(buy.status, 202);
  clock.advance(100);
  assert.deepEqual((await command(foreignCancel.body.data.sequence, buyer)).body.data.result, { reason: 'ORDER_NOT_OPEN' });
  assert.deepEqual((await command(buy.body.data.sequence, buyer)).body.data.result, {
    orderId: buy.body.data.sequence, filled: '0.2', resting: '0', cancelled: '0', reason: 'COMPLETE',
  });
  assert.deepEqual(await balances(seller), [balance('BTC', '0.4', '0.4'), balance('USDT', '10001.998', '0')]);
  assert.deepEqual(await balances(buyer), [balance('BTC', '1.1996', '0'), balance('USDT', '9998', '0')]);

  const executionsPath = '/v1/exchange/spot/executions';
  assert.equal((await http(stack, executionsPath)).status, 401);
  const other = await register(stack);
  assert.deepEqual((await http(stack, executionsPath, { headers: other.auth })).body.data, { items: [], nextCursor: null });
  const shared = { id: '1', symbol: 'BTCUSDT', price: '10', quantity: '0.2', executedAt: clock.now() };
  assert.deepEqual((await http(stack, executionsPath, { headers: seller.auth })).body.data, {
    items: [{ ...shared, orderId, side: 'SELL', role: 'maker', fee: '0.002', feeAsset: 'USDT' }], nextCursor: null,
  });
  assert.deepEqual((await http(stack, executionsPath, { headers: buyer.auth })).body.data, {
    items: [{ ...shared, orderId: buy.body.data.sequence, side: 'BUY', role: 'taker', fee: '0.0004', feeAsset: 'BTC' }], nextCursor: null,
  });

  stack.app.flags.set('maintenance', true, 'test');
  assert.deepEqual((await http(stack, '/v1/exchange/availability')).body.data.capabilities.spot,
    { state: 'CLOSED', reason: 'MAINTENANCE' });
  assert.equal((await place({ ...sell, clientRequestId: 'during-maintenance' }, seller)).status, 503);
  const cancellation = await cancel(seller, 'cancel');
  assert.equal(cancellation.status, 202);
  clock.advance(100);
  assert.deepEqual((await command(cancellation.body.data.sequence, seller)).body.data.result,
    { orderId, cancelled: '0.4', reason: 'CANCELLED' });
  assert.equal((await cancel(seller, 'cancel')).status, 200);
  assert.deepEqual(await balances(seller), [balance('BTC', '0.8', '0'), balance('USDT', '10001.998', '0')]);
  assert.deepEqual((await http(stack, bookPath)).body.data.asks, []);
  assert.deepEqual(new SpotLedger(stack.app.db).reconcile(), []);
});

test('sandbox order history is durable, private, filtered and paginates by exclusive sequence', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'veltrix-spot-orders-'));
  const env = { DATABASE_PATH: join(directory, 'sandbox.sqlite'), MARKET_DATA_MODE: 'simulated' };
  const clock = new ManualClock();
  const start = () => startStack('ws://127.0.0.1:1', env, undefined, { clock, sandboxSpot: instrument });
  let stack = await start();
  t.after(async () => {
    await stack.app.stop();
    rmSync(directory, { recursive: true, force: true });
  });

  assert.equal((await http(stack, ordersPath)).status, 401);
  assert.equal((await http(stack, ordersPath + '/1')).status, 401);
  const seller = await register(stack);
  const buyer = await register(stack);
  const list = async (user: TestUser, query = '') => {
    const response = await http(stack, ordersPath + query, { headers: user.auth });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return response.body.data;
  };
  const getOrder = (user: TestUser, id: string) => http(stack, ordersPath + '/' + id, { headers: user.auth });
  const post = async (user: TestUser, path: string, input: unknown): Promise<string> => {
    const response = await http(stack, path, jsonPost(input, user.auth));
    assert.equal(response.status, 202);
    return response.body.data.sequence as string;
  };
  const sell = { type: 'LIMIT', symbol: 'BTCUSDT', side: 'SELL', limitPrice: '10', quantity: '0.6', timeInForce: 'GTC' };
  const first = await post(seller, ordersPath, { ...sell, clientRequestId: 'first' });
  assert.deepEqual(await list(seller), { items: [], nextCursor: null });
  assert.equal((await getOrder(seller, first)).status, 404);
  clock.advance(100);
  const createdAt = clock.now();
  const open = {
    id: first, symbol: 'BTCUSDT', side: 'SELL', type: 'LIMIT', limitPrice: '10', quantity: '0.6',
    filledQuantity: '0', remainingQuantity: '0.6', cancelledQuantity: '0', timeInForce: 'GTC',
    status: 'OPEN', createdAt, updatedAt: createdAt,
  };
  assert.deepEqual(await list(seller, '?status=OPEN'), { items: [open], nextCursor: null });
  const read = await getOrder(seller, first);
  assert.equal(read.status, 200);
  assert.equal(read.headers.get('cache-control'), 'no-store');
  assert.deepEqual(read.body, { ok: true, data: open });
  const absent = await getOrder(seller, '9223372036854775807');
  assert.equal(absent.status, 404);
  assert.equal(absent.body.error.code, 'NOT_FOUND');
  for (const [user, id] of [[buyer, first], [seller, '0'], [seller, '9223372036854775808'], [seller, 'abc']] as const) {
    const notFound = await getOrder(user, id);
    assert.equal(notFound.status, 404);
    assert.deepEqual(notFound.body.error, absent.body.error);
  }
  assert.deepEqual(await list(buyer), { items: [], nextCursor: null });
  const second = await post(seller, ordersPath, { ...sell, quantity: '0.2', limitPrice: '15', timeInForce: 'POST_ONLY', clientRequestId: 'second' });
  const buy = await post(buyer, ordersPath, { ...sell, side: 'BUY', quantity: '0.2', timeInForce: 'IOC', clientRequestId: 'buy' });
  clock.advance(100);
  const updatedAt = clock.now();
  const partial = { ...open, status: 'PARTIALLY_FILLED', filledQuantity: '0.2', remainingQuantity: '0.4', updatedAt };
  assert.deepEqual(await list(seller, '?status=PARTIALLY_FILLED'), { items: [partial], nextCursor: null });
  const filled = await list(buyer, '?status=FILLED');
  assert.equal(filled.items.length, 1);
  assert.equal(filled.items[0].id, buy);
  assert.equal(filled.items[0].timeInForce, 'IOC');
  const page = await list(seller, '?limit=1');
  assert.equal(page.items[0].id, second);
  assert.equal(page.items[0].timeInForce, 'POST_ONLY');
  assert.equal(page.nextCursor, second);
  assert.deepEqual(await list(seller, '?limit=1&before=' + page.nextCursor), { items: [partial], nextCursor: null });

  for (const query of ['?before=0', '?before=9223372036854775808', '?limit=201', '?status=missing']) {
    assert.equal((await http(stack, ordersPath + query, { headers: seller.auth })).status, 400);
  }
  await stack.app.stop();
  stack = await start();
  assert.deepEqual(await list(seller, '?limit=1&before=' + second), { items: [partial], nextCursor: null });
  assert.deepEqual((await getOrder(seller, first)).body, { ok: true, data: partial });
  stack.app.flags.set('maintenance', true, 'test');
  await post(seller, ordersPath + '/' + first + '/cancel', { clientRequestId: 'cancel' });
  clock.advance(100);
  const cancelled = { ...partial, status: 'CANCELLED', remainingQuantity: '0', cancelledQuantity: '0.4', updatedAt: clock.now() };
  assert.deepEqual(await list(seller, '?status=CANCELLED'), { items: [cancelled], nextCursor: null });
  assert.deepEqual((await getOrder(seller, first)).body, { ok: true, data: cancelled });
  assert.deepEqual(await list(buyer, '?status=CANCELLED'), { items: [], nextCursor: null });
});

test('spot sandbox rejects a nonlocal server, live data mode, and LIVE trading', () => {
  const local = loadConfig({ ...TEST_ENV, MARKET_DATA_MODE: 'simulated' });
  assert.throws(() => createApp({ ...local, nodeEnv: 'production' }, { sandboxSpot: instrument }),
    /requires a local simulated backend with LIVE disabled/);
  for (const env of [{ HOST: '0.0.0.0' }, { MARKET_DATA_MODE: 'live' }, { LIVE_TRADING_ENABLED: 'true' }]) {
    const config = loadConfig({ ...TEST_ENV, MARKET_DATA_MODE: 'simulated', ...env });
    assert.throws(() => createApp(config, { sandboxSpot: instrument }), /requires a local simulated backend with LIVE disabled/);
  }
});

test('two sandbox markets share quote funds and expose isolated books, trades and private histories', async (t) => {
  const eth = { ...instrument, symbol: 'ETHUSDT', base: 'ETH' };
  const clock = new ManualClock();
  const stack = await startStack('ws://127.0.0.1:1', { MARKET_DATA_MODE: 'simulated' }, undefined,
    { clock, sandboxSpot: [instrument, eth] });
  t.after(() => stack.app.stop());
  const seller = await register(stack);
  const buyer = await register(stack);
  const get = (path: string, user?: TestUser) => http(stack, path, user ? { headers: user.auth } : undefined);
  const submit = async (user: TestUser, symbol: string, side: 'BUY' | 'SELL', key: string, price: string, quantity = '0.5') => {
    const res = await http(stack, ordersPath, jsonPost({
      type: 'LIMIT', symbol, side, limitPrice: price, quantity, timeInForce: 'GTC', clientRequestId: key,
    }, user.auth));
    assert.equal(res.status, 202);
    return res.body.data.sequence as string;
  };
  const cancel = (user: TestUser, id: string, key: string) =>
    http(stack, ordersPath + '/' + id + '/cancel', jsonPost({ clientRequestId: key }, user.auth));
  const balance = async (user: TestUser) => (await get(accountsPath, user)).body.data.balances.map(
    (b: { asset: string; available: string; locked: string }) => [b.asset, b.available, b.locked]);
  assert.deepEqual((await get(marketsPath)).body.data.items.map((m: { symbol: string }) => m.symbol), ['BTCUSDT', 'ETHUSDT']);
  assert.deepEqual(await balance(buyer), [['BTC', '1', '0'], ['ETH', '1', '0'], ['USDT', '10000', '0']]);
  const btcSell = await submit(seller, 'BTCUSDT', 'SELL', 'btc-sell', '100');
  const ethSell = await submit(seller, 'ETHUSDT', 'SELL', 'eth-sell', '20');
  const pending = await submit(seller, 'ETHUSDT', 'SELL', 'eth-pending', '30', '0.1');
  const cancellation = await cancel(seller, pending, 'eth-cancel');
  assert.equal(cancellation.status, 202);
  clock.advance(100);
  assert.equal((await get(commandPath(cancellation.body.data.sequence), seller)).body.data.result.reason, 'CANCELLED');
  assert.equal((await cancel(seller, pending, 'eth-cancel')).status, 200);
  assert.equal((await get(ordersPath + '/' + ethSell, buyer)).status, 404);
  assert.deepEqual((await get(bookPath)).body.data.asks, [{ price: '100', quantity: '0.5' }]);
  assert.deepEqual((await get(marketsPath + '/ETHUSDT/book')).body.data.asks, [{ price: '20', quantity: '0.5' }]);
  await submit(buyer, 'BTCUSDT', 'BUY', 'btc-buy', '100');
  await submit(buyer, 'ETHUSDT', 'BUY', 'eth-buy', '20');
  clock.advance(100);
  assert.deepEqual(await balance(buyer), [['BTC', '1.499', '0'], ['ETH', '1.499', '0'], ['USDT', '9940', '0']]);
  assert.deepEqual((await get(ordersPath, seller)).body.data.items.map((o: {id: string}) => o.id), [pending, ethSell, btcSell]);
  const executions = (await get('/v1/exchange/spot/executions', buyer)).body.data.items;
  assert.deepEqual(executions.map((e: {symbol:string; feeAsset:string}) => [e.symbol, e.feeAsset]).sort(),
    [['BTCUSDT', 'BTC'], ['ETHUSDT', 'ETH']]);
  for (const symbol of ['BTCUSDT', 'ETHUSDT']) {
    const trades = (await get(marketsPath + '/' + symbol + '/trades')).body.data.items;
    assert.equal(trades.length, 1);
    assert.equal(trades[0].symbol, symbol);
  }
  await submit(buyer, 'BTCUSDT', 'BUY', 'reserve-btc', '9900', '1');
  clock.advance(100);
  const tooMuch = await submit(buyer, 'ETHUSDT', 'BUY', 'overspend-eth', '100', '1');
  clock.advance(100);
  assert.equal((await get(commandPath(tooMuch), buyer)).body.data.result.reason, 'INSUFFICIENT_FUNDS');
  assert.deepEqual((await balance(buyer)).at(-1), ['USDT', '40', '9900']);
  assert.deepEqual(new SpotLedger(stack.app.db).reconcile(), []);
});

test('private account view atomically reflects balances and recent orders across markets, never another owner', async (t) => {
  const eth = { ...instrument, symbol: 'ETHUSDT', base: 'ETH' };
  const clock = new ManualClock();
  const stack = await startStack('ws://127.0.0.1:1', { MARKET_DATA_MODE: 'simulated' }, undefined,
    { clock, sandboxSpot: [instrument, eth] });
  t.after(() => stack.app.stop());
  const alice = await register(stack);
  const bob = await register(stack);
  const viewPath = '/v1/exchange/spot/account-view';
  assert.equal((await http(stack, viewPath)).status, 401);
  const snapshot = async (user: TestUser, limit = 5) => {
    const response = await http(stack, viewPath + '?limit=' + limit, { headers: user.auth });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return response.body.data;
  };
  const place = async (user: TestUser, symbol: string, side: string, price: string, key: string) => {
    const response = await http(stack, ordersPath, jsonPost({ type: 'LIMIT', symbol, side,
      limitPrice: price, quantity: '0.5', timeInForce: 'GTC', clientRequestId: key }, user.auth));
    assert.equal(response.status, 202);
    return response.body.data.sequence as string;
  };
  const btcOrder = await place(alice, 'BTCUSDT', 'BUY', '100', 'btc');
  const ethOrder = await place(alice, 'ETHUSDT', 'BUY', '20', 'eth');
  clock.advance(100);
  let view = await snapshot(alice, 1);
  assert.deepEqual(view.valuation, { quoteAsset: 'USDT', marks: [
    { symbol: 'BTCUSDT', base: 'BTC', price: null, executedAt: null },
    { symbol: 'ETHUSDT', base: 'ETH', price: null, executedAt: null },
  ] });

  assert.deepEqual(view.orders.items.map((r: {id:string}) => r.id), [ethOrder]);
  assert.equal(view.orders.nextCursor, ethOrder);
  assert.deepEqual(view.balances.find((b: {asset:string}) => b.asset === 'USDT'),
    { account: 'spot', asset: 'USDT', available: '9940', locked: '60' });
  assert.deepEqual((await snapshot(bob)).orders.items, []);
  const sell = await place(bob, 'ETHUSDT', 'SELL', '20', 'sell');
  clock.advance(100);
  view = await snapshot(alice);
  assert.deepEqual(view.orders.items.map((r: {id:string;status:string}) => [r.id,r.status]), [[ethOrder,'FILLED'],[btcOrder,'OPEN']]);
  assert.equal(view.balances.find((b: {asset:string}) => b.asset === 'ETH').available, '1.4995');
  assert.equal(view.balances.find((b: {asset:string}) => b.asset === 'USDT').locked, '50');
  assert.equal(view.valuation.marks[0].price, null); // an open BTC bid is not a trade
  assert.equal(view.valuation.marks[1].price, '20');
  assert.ok(view.valuation.marks[1].executedAt <= view.serverTime);
  assert.deepEqual((await snapshot(bob)).valuation, view.valuation);

  assert.deepEqual((await snapshot(bob)).orders.items.map((r: {id:string}) => r.id), [sell]);
  const secondSell = await place(bob, 'ETHUSDT', 'SELL', '30', 'sell2');
  clock.advance(100);
  assert.equal((await snapshot(alice)).valuation.marks[1].price, '20'); // resting ask ignored
  await place(alice, 'ETHUSDT', 'BUY', '30', 'buy2');
  clock.advance(100);
  const later = await snapshot(alice);
  assert.equal(later.valuation.marks[1].price, '30');
  assert.ok(later.valuation.marks[1].executedAt > view.valuation.marks[1].executedAt);
  assert.equal((await snapshot(bob)).orders.items[0].id, secondSell);
  assert.equal((await http(stack, viewPath + '?limit=201', { headers: alice.auth })).status, 400);
});
