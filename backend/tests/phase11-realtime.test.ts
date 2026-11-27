/**
 * Phase 11, the whole real-time path through real sockets: the exchange feed (local Bybit imitation
 * over WebSocket) moves → the VeltriX book and spread → the WebSocket gateway pushes the new quote to a
 * client → the waiting stop order triggers and fills at the VeltriX price → ledger, notification,
 * journal and statistics. Nothing is filled by the test itself: it only moves the exchange price.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import type { Stack } from './e2e-support.ts';
import { TestWsClient, http, jsonPost, register, startStack, waitFor, waitLive } from './e2e-support.ts';

let fake: FakeBybitServer;
let stack: Stack;

before(async () => {
  fake = new FakeBybitServer({ deltaIntervalMs: 50 });
  stack = await startStack(await fake.start(), { DEMO_LIMIT_CHECK_MS: '100' });
  await waitLive(stack);
});

after(async () => {
  await stack.app.stop();
  await fake.stop();
});

type Order = { orderId: string; status: string; type: string; triggered: boolean; averagePrice: string | null; filledQuantity: string; ocoGroupId: string | null; quoteDelta: string; fee: string };
const order = async (auth: Record<string, string>, id: string): Promise<Order> => (await http(stack, `/v1/demo/orders/${id}`, { headers: auth })).body.data.order;
const balance = async (auth: Record<string, string>, asset: string): Promise<{ free: string; locked: string }> =>
  (await http(stack, '/v1/demo/account', { headers: auth })).body.data.balances.find((b: { asset: string }) => b.asset === asset);

async function withBtc(tag: string) {
  const user = await register(stack);
  const buy = await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: `rt-buy-${tag}`, symbol: 'BTCUSDT', side: 'BUY', quantity: '0.01' }, user.auth));
  assert.equal(buy.body.data.order.status, 'FILLED');
  return { user, bought: buy.body.data.order as Order };
}

describe('Phase 11 in real time: feed → WebSocket gateway → trigger → fill', () => {
  it('Stop Loss: the exchange price falls, the client gets the new quote over WebSocket, the stop triggers and sells at the VeltriX bid', async () => {
    fake.movePrice('BTCUSDT', 60_000);
    const { user, bought } = await withBtc('sl');
    const ws = await TestWsClient.connect(stack.wsUrl);
    ws.send({ op: 'subscribe', channel: 'quote', symbol: 'BTCUSDT' });
    const first = await ws.next('quote');
    assert.equal(first.data.bid, '59940');

    const placed = await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: 'rt-sl-0001', symbol: 'BTCUSDT', side: 'SELL', type: 'STOP_MARKET', quantity: '0.01', stopPrice: '59000' }, user.auth));
    assert.equal(placed.status, 201);
    const id = placed.body.data.order.orderId as string;
    // Not before the price is there: several matching rounds pass, the order still waits.
    await new Promise((r) => setTimeout(r, 350));
    assert.deepEqual([(await order(user.auth, id)).status, (await order(user.auth, id)).triggered], ['NEW', false]);

    const seen = ws.messages.length;
    fake.movePrice('BTCUSDT', 58_900); // VeltriX bid = 58900 × (1 − 0.1 %) = 58841.1 — under the stop
    const pushed = await ws.next('quote', seen, 3_000, (m) => Number(m.data.bid) < 59_000);
    assert.equal(pushed.data.bid, '58841.1');
    const done = await waitFor(async () => {
      const o = await order(user.auth, id);
      return o.status === 'FILLED' ? o : null;
    }, 5_000, 'stop order filled');
    assert.deepEqual([done.triggered, done.filledQuantity, done.averagePrice], [true, '0.01', '58841.1'], 'filled at the VeltriX bid of that moment, not at the stop price');

    // Money: 0.01 BTC left the account, USDT came in minus the fee; nothing stays reserved.
    const after = await balance(user.auth, 'BTC');
    assert.deepEqual([after.free, after.locked], ['0', '0']);
    // Statistics from the ledger: one losing sale. Realized = what the sale brought minus what the
    // purchase took, both with their fees — exactly the two USDT movements of the account.
    const perf = (await http(stack, '/v1/portfolio/performance', { headers: user.auth })).body.data;
    assert.deepEqual([bought.quoteDelta, done.quoteDelta, done.fee], ['-601.2057051', '587.822589', '0.588411']);
    assert.equal(perf.totals.realizedPnl, '-13.3831161');
    assert.equal(perf.totals.fees, '1.1890161');
    const usdt = await balance(user.auth, 'USDT');
    assert.equal(usdt.free, '9986.6168839', '10 000 − 13.3831161: the balance moved by exactly the realized result');
    assert.deepEqual([perf.totals.wins, perf.totals.losses], [0, 1]);
    // The user is told twice: the stop triggered, the sale was filled.
    const notes = (await http(stack, '/v1/notifications', { headers: user.auth })).body.data.items.map((n: { title: string }) => n.title);
    assert.ok(notes.some((t: string) => /стоп-заявка BTC сработала/.test(t)), notes.join(' | '));
    assert.ok(notes.some((t: string) => /продажа BTC исполнена/.test(t)), notes.join(' | '));
    // The journal has the fill of this order.
    const journal = (await http(stack, '/v1/journal', { headers: user.auth })).body.data.items as Array<{ orderId: string; type: string }>;
    assert.ok(journal.some((j) => j.orderId === id && j.type === 'STOP_MARKET'));

    // Replay protection: the same request again returns the same order, nothing new is sold.
    const again = await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: 'rt-sl-0001', symbol: 'BTCUSDT', side: 'SELL', type: 'STOP_MARKET', quantity: '0.01', stopPrice: '59000' }, user.auth));
    assert.deepEqual([again.body.data.order.orderId, again.body.data.replayed], [id, true]);
    ws.close();
  });

  it('OCO: the price rises to the target, the limit leg fills, the stop leg is cancelled, the reservation is gone', async () => {
    fake.movePrice('BTCUSDT', 60_000);
    await waitFor(async () => (await http(stack, '/v1/market/quote?symbol=BTCUSDT')).body.data?.bid === '59940', 3_000, 'price back at 60000');
    const { user } = await withBtc('oco');
    const res = await http(stack, '/v1/demo/orders/oco', jsonPost({ clientOrderId: 'rt-oco-0001', symbol: 'BTCUSDT', side: 'SELL', quantity: '0.01', limitPrice: '61000', stopPrice: '59000' }, user.auth));
    assert.equal(res.status, 201);
    const [lim, stop] = res.body.data.orders as Order[];
    assert.equal((await balance(user.auth, 'BTC')).locked, '0.01');

    fake.movePrice('BTCUSDT', 61_200); // VeltriX bid 61138.8 ≥ 61000
    const filled = await waitFor(async () => {
      const o = await order(user.auth, lim!.orderId);
      return o.status === 'FILLED' ? o : null;
    }, 5_000, 'OCO limit leg filled');
    assert.ok(Number(filled.averagePrice) >= 61_000, `sold not worse than the limit: ${filled.averagePrice}`);
    const other = await order(user.auth, stop!.orderId);
    assert.deepEqual([other.status, other.triggered, other.filledQuantity], ['CANCELLED', false, '0']);
    const btc = await balance(user.auth, 'BTC');
    assert.deepEqual([btc.free, btc.locked], ['0', '0']);
    // The stop leg can not come back to life when the price falls under its stop later.
    fake.movePrice('BTCUSDT', 58_000);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal((await order(user.auth, stop!.orderId)).status, 'CANCELLED');
  });

  it('a stale feed never triggers: while the exchange is silent the stop waits, and the price that comes back decides', async () => {
    fake.movePrice('BTCUSDT', 60_000);
    await waitFor(async () => (await http(stack, '/v1/market/quote?symbol=BTCUSDT')).body.data?.bid === '59940', 3_000, 'price back at 60000');
    const { user } = await withBtc('stale');
    const placed = await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: 'rt-stale-001', symbol: 'BTCUSDT', side: 'SELL', type: 'STOP_MARKET', quantity: '0.01', stopPrice: '59000' }, user.auth));
    const id = placed.body.data.order.orderId as string;
    fake.pauseDeltas();
    await waitFor(async () => (await http(stack, '/v1/market/quote?symbol=BTCUSDT')).status === 503, 4_000, 'quotes refused as stale');
    await new Promise((r) => setTimeout(r, 400));
    assert.equal((await order(user.auth, id)).status, 'NEW', 'no trigger without a live price');
    fake.resumeDeltas();
    await waitFor(async () => (await http(stack, '/v1/market/quote?symbol=BTCUSDT')).status === 200, 4_000, 'quotes live again');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal((await order(user.auth, id)).status, 'NEW', 'the price is back above the stop: still waiting');
    await http(stack, `/v1/demo/orders/${id}/cancel`, { method: 'POST', headers: user.auth });
  });
});
