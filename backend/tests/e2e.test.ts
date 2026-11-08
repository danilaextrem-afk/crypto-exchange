/**
 * End-to-end tests: real sockets, real HTTP, real SQLite, the real engine, against the local Bybit
 * imitation. The test client is Node's built-in WebSocket (an independent implementation).
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import { http, jsonPost, market, rawUpgrade, register, startStack, TestWsClient, waitFor, waitLive } from './e2e-support.ts';
import type { Stack } from './e2e-support.ts';

let fake: FakeBybitServer;
let stack: Stack;
const extraStacks: Stack[] = [];
const extraFakes: FakeBybitServer[] = [];

/** A separate service instance with its own Bybit imitation, so tests never share connections. */
async function extraStack(env: Record<string, string>, fakeOptions: ConstructorParameters<typeof FakeBybitServer>[0] = {}): Promise<Stack> {
  const ownFake = new FakeBybitServer({ deltaIntervalMs: 50, ...fakeOptions });
  extraFakes.push(ownFake);
  const s = await startStack(await ownFake.start(), env);
  extraStacks.push(s);
  return s;
}

const balance = (body: any, asset: string): string => body.data.balances.find((b: { asset: string }) => b.asset === asset)?.free;

before(async () => {
  fake = new FakeBybitServer({ deltaIntervalMs: 50 });
  stack = await startStack(await fake.start(), { WS_ALLOWED_ORIGINS: 'https://app.veltrix.example' });
  await waitLive(stack);
});

after(async () => {
  for (const s of extraStacks) await s.app.stop();
  for (const f of extraFakes) await f.stop();
  await stack.app.stop();
  await fake.stop();
});

describe('E2E: market data over HTTP', () => {
  it('serves health, readiness and public config', async () => {
    assert.equal((await http(stack, '/health')).body.data.status, 'ok');
    assert.equal((await http(stack, '/ready')).status, 200);
    const config = (await http(stack, '/v1/config')).body.data;
    assert.equal(config.defaultSymbol, 'BTCUSDT');
    assert.equal(config.dataMode, 'live');
    assert.deepEqual(config.pairs, [
      { symbol: 'BTCUSDT', baseAsset: 'BTC', quoteAsset: 'USDT', coinId: 'bitcoin', tickSize: '0.01', quantityStep: '0.000001', minQuantity: '0.00005', rulesSource: 'config' },
    ]);
    assert.equal(config.demo.mode, 'DEMO');
    assert.equal(config.spread.bidPercent, '0.1');
    assert.equal(config.features.aiAssistant, false);
    assert.equal(config.marketDataPath, '/v1/cg');
  });

  it('returns a VeltriX quote that keeps the raw Bybit price separate and explains the spread', async () => {
    const res = await http(stack, '/v1/market/quote?symbol=BTCUSDT');
    assert.equal(res.status, 200);
    const q = res.body.data;
    assert.equal(q.source.bid, '60000');
    assert.equal(q.source.ask, '60000.5');
    assert.equal(q.bid, '59940');
    assert.equal(q.ask, '60060.51');
    assert.equal(q.spread.bidMarkup, '60');
    assert.equal(q.spread.askMarkup, '60.01');
    assert.match(q.disclosure, /DEMO/);
    assert.ok(q.ageMs < 600);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.ok(res.headers.get('x-request-id'));
    assert.equal((await http(stack, '/v1/market/quote')).body.data.symbol, 'BTCUSDT', 'default pair');
    const unknown = await http(stack, '/v1/market/quote?symbol=DOGEUSDT');
    assert.equal(unknown.status, 400);
    assert.equal(unknown.body.error.code, 'UNKNOWN_SYMBOL');
  });

  it('returns the order book with VeltriX and raw levels side by side', async () => {
    const res = await http(stack, '/v1/market/orderbook?depth=3');
    assert.equal(res.status, 200);
    assert.equal(res.body.data.quote.asks.length, 3);
    assert.equal(res.body.data.source.bids.length, 3);
    assert.equal(res.body.data.quote.bids[0].price, '59940');
    assert.equal((await http(stack, '/v1/market/orderbook?depth=0')).status, 400);
    assert.equal((await http(stack, '/v1/market/orderbook?depth=abc')).status, 400);
  });

  it('lists quotes of every pair in one call', async () => {
    const res = await http(stack, '/v1/market/quotes');
    assert.equal(res.body.data.quotes.length, 1);
    assert.equal(res.body.data.quotes[0].quote.bid, '59940');
  });
});

describe('E2E: DEMO trading over HTTP (signed-in users)', () => {
  it('a new account starts with virtual funds and a DEMO label everywhere', async () => {
    const user = await register(stack);
    const res = await http(stack, '/v1/demo/account', { headers: user.auth });
    assert.equal(res.status, 200);
    assert.equal(res.body.mode, 'DEMO');
    assert.deepEqual(res.body.data.balances, [
      { asset: 'USDT', free: '10000', locked: '0' },
      { asset: 'BTC', free: '0', locked: '0' },
    ]);
    assert.equal(res.body.data.accountId, user.userId);
  });

  it('places an order, replays it safely and shows paginated history', async () => {
    const { auth } = await register(stack);
    const body = { clientOrderId: 'e2e-order-0001', symbol: 'BTCUSDT', side: 'BUY', quantity: '0.01' };
    const first = await http(stack, '/v1/demo/orders', jsonPost(body, auth));
    assert.equal(first.status, 201);
    assert.equal(first.body.mode, 'DEMO');
    assert.equal(first.body.data.replayed, false);
    assert.equal(first.body.data.order.status, 'FILLED');
    assert.equal(first.body.data.order.fills[0].price, '60060.51');

    const replay = await http(stack, '/v1/demo/orders', jsonPost(body, auth));
    assert.equal(replay.status, 200);
    assert.equal(replay.body.data.replayed, true);
    assert.equal(replay.body.data.order.orderId, first.body.data.order.orderId);

    const conflict = await http(stack, '/v1/demo/orders', jsonPost({ ...body, quantity: '0.02' }, auth));
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error.code, 'IDEMPOTENCY_CONFLICT');

    const account = await http(stack, '/v1/demo/account', { headers: auth });
    assert.equal(balance(account.body, 'BTC'), '0.01');
    await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: 'e2e-order-0002', side: 'BUY', quantity: '0.01' }, auth));
    const page1 = await http(stack, '/v1/demo/orders?limit=1', { headers: auth });
    assert.equal(page1.body.data.items.length, 1);
    assert.equal(page1.body.data.items[0].clientOrderId, 'e2e-order-0002', 'newest first');
    const page2 = await http(stack, `/v1/demo/orders?limit=1&before=${page1.body.data.nextCursor}`, { headers: auth });
    assert.equal(page2.body.data.items[0].clientOrderId, 'e2e-order-0001');
    assert.equal(page2.body.data.nextCursor, null);
    const one = await http(stack, `/v1/demo/orders/${first.body.data.order.orderId}`, { headers: auth });
    assert.equal(one.body.data.order.clientOrderId, 'e2e-order-0001');
    assert.equal((await http(stack, '/v1/demo/trades', { headers: auth })).body.data.items.length, 2);
    const ledger = (await http(stack, '/v1/demo/ledger', { headers: auth })).body.data.items;
    assert.deepEqual(ledger.map((e: { kind: string }) => e.kind).reverse(), ['INITIAL_DEPOSIT', 'TRADE', 'TRADE', 'FEE', 'TRADE', 'TRADE', 'FEE']);
    assert.equal((await http(stack, '/v1/demo/orders/demo_ord_nope', { headers: auth })).status, 404);
  });

  it('rejects an order that the virtual balance can not pay for', async () => {
    const { auth } = await register(stack);
    const res = await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: 'e2e-too-big-01', side: 'BUY', quantity: '1' }, auth));
    assert.equal(res.status, 201);
    assert.equal(res.body.data.order.status, 'REJECTED');
    assert.equal(res.body.data.order.rejectReason, 'INSUFFICIENT_FUNDS');
  });

  it('20 simultaneous HTTP orders from one user: balance stays consistent', async () => {
    const { auth } = await register(stack);
    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: `e2e-par-${String(i).padStart(4, '0')}`, side: 'BUY', quantity: '0.01' }, auth)),
      ),
    );
    const filled = responses.filter((r) => r.body.data.order.status === 'FILLED').length;
    assert.equal(filled, 16, '16 x 601.2057051 USDT fit into 10000 USDT');
    const account = await http(stack, '/v1/demo/account', { headers: auth });
    assert.equal(balance(account.body, 'BTC'), '0.16');
    assert.equal(balance(account.body, 'USDT'), '380.7087184');
  });

  it('resets the demo account to the initial balance', async () => {
    const { auth } = await register(stack);
    await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: 'e2e-reset-001', side: 'BUY', quantity: '0.01' }, auth));
    const reset = await http(stack, '/v1/demo/account/reset', { method: 'POST', headers: auth });
    assert.equal(reset.status, 200);
    assert.equal(balance(reset.body, 'USDT'), '10000');
    assert.equal(balance(reset.body, 'BTC'), '0');
    assert.ok(reset.body.data.resetAt > 0);
    assert.equal((await http(stack, '/v1/demo/orders', { headers: auth })).body.data.items.length, 0);
  });

  it('validates requests strictly', async () => {
    const { auth } = await register(stack);
    const post = (body: unknown, headers: Record<string, string> = {}) => http(stack, '/v1/demo/orders', jsonPost(body, { ...auth, ...headers }));
    assert.equal((await post({ clientOrderId: 'e2e-v-0001', side: 'BUY', quantity: 0.01 })).body.error.code, 'INVALID_QUANTITY', 'numbers are refused');
    assert.equal((await post({ clientOrderId: 'e2e-v-0002', side: 'BUY', quantity: '1e-2' })).body.error.code, 'INVALID_QUANTITY');
    assert.equal((await post({ clientOrderId: 'short', side: 'BUY', quantity: '0.01' })).status, 400);
    assert.equal((await post({ clientOrderId: 'e2e-v-0003', side: 'HOLD', quantity: '0.01' })).status, 400);
    assert.equal((await post({ clientOrderId: 'e2e-v-0004', side: 'BUY', quantity: '0.01', type: 'LIMIT' })).status, 400);
    assert.equal((await post({ clientOrderId: 'e2e-v-0007', symbol: 'ETHUSDT', side: 'BUY', quantity: '0.01' })).body.error.code, 'UNKNOWN_SYMBOL');
    const unknown = await post({ clientOrderId: 'e2e-v-0005', side: 'BUY', quantity: '0.01', price: '1' });
    assert.deepEqual(unknown.body.error.details, { fields: ['price'] });
    assert.equal((await post('{not json')).status, 400);
    assert.equal((await post([])).status, 400);
    const wrongType = await http(stack, '/v1/demo/orders', { method: 'POST', headers: { ...auth, 'content-type': 'text/plain' }, body: '{}' });
    assert.equal(wrongType.status, 415);
    const big = await post({ clientOrderId: 'e2e-v-0006', side: 'BUY', quantity: '0.01', pad: 'x'.repeat(20_000) });
    assert.equal(big.status, 413);
    assert.equal((await http(stack, '/nope')).status, 404);
    const wrongMethod = await http(stack, '/v1/market/quote', { method: 'DELETE' });
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get('allow'), 'GET');
    assert.equal((await http(stack, '/v1/demo/orders?limit=999', { headers: auth })).status, 400);
    assert.equal((await http(stack, '/v1/demo/orders?before=abc', { headers: auth })).status, 400);
  });
});

describe('E2E: several pairs', () => {
  it('streams, quotes and trades every configured pair with its own book', async () => {
    const s = await extraStack(
      { MARKET_PAIRS: 'BTC/USDT,ETH/USDT' },
      { symbols: { BTCUSDT: { price: 60_000, step: 0.5 }, ETHUSDT: { price: 3_000, step: 0.05 } } },
    );
    await waitLive(s);
    const eth = await http(s, '/v1/market/quote?symbol=ETHUSDT');
    assert.equal(eth.body.data.source.bid, '3000');
    assert.equal(eth.body.data.bid, '2997', '3000 - 0.1%');
    const user = await register(s);
    const order = await http(s, '/v1/demo/orders', jsonPost({ clientOrderId: 'e2e-eth-0001', symbol: 'ETHUSDT', side: 'BUY', quantity: '0.5' }, user.auth));
    assert.equal(order.body.data.order.status, 'FILLED');
    assert.equal(order.body.data.order.baseAsset, 'ETH');
    const account = await http(s, '/v1/demo/account', { headers: user.auth });
    assert.deepEqual(account.body.data.balances.map((b: { asset: string }) => b.asset), ['USDT', 'BTC', 'ETH']);
    assert.equal(balance(account.body, 'ETH'), '0.5');
    const onlyEth = await http(s, '/v1/demo/orders?symbol=ETHUSDT', { headers: user.auth });
    assert.equal(onlyEth.body.data.items.length, 1);
    const client = await TestWsClient.connect(s.wsUrl);
    try {
      const hello = await client.next('hello');
      assert.deepEqual(hello.symbols, ['BTCUSDT', 'ETHUSDT']);
      client.send({ op: 'subscribe', channel: 'quote', symbol: 'ETHUSDT' });
      assert.equal((await client.next('quote')).data.symbol, 'ETHUSDT');
      client.send({ op: 'subscribe', channel: 'quote', symbol: 'XRPUSDT' });
      assert.equal((await client.next('error')).code, 'UNKNOWN_SYMBOL');
    } finally {
      client.close();
    }
  });
});

describe('E2E: WebSocket API', () => {
  it('streams quotes and order books with transparent spread data', async () => {
    const client = await TestWsClient.connect(stack.wsUrl);
    try {
      const hello = await client.next('hello');
      assert.equal(hello.defaultSymbol, 'BTCUSDT');
      assert.equal(hello.protocol, 2);
      assert.equal((await client.next('status')).data.status, 'live');
      client.send({ op: 'subscribe', channel: 'quote' });
      assert.equal((await client.next('subscribed')).symbol, 'BTCUSDT');
      const first = await client.next('quote');
      const mark = client.messages.length;
      const second = await client.next('quote', mark);
      assert.ok(second.seq > first.seq, 'sequence numbers increase');
      assert.equal(second.data.bid, '59940');
      assert.equal(second.data.source.ask, '60000.5');
      client.send({ op: 'subscribe', channel: 'orderbook', depth: 5 });
      const book = await client.next('orderbook');
      assert.equal(book.data.quote.bids.length, 5);
      assert.equal(book.data.source.asks.length, 5);
    } finally {
      client.close();
    }
  });

  it('answers ping, reports bad messages and stops after unsubscribe', async () => {
    const client = await TestWsClient.connect(stack.wsUrl);
    try {
      client.send({ op: 'ping' });
      await client.next('pong');
      client.send('not json');
      assert.equal((await client.next('error')).code, 'INVALID_JSON');
      client.send({ op: 'subscribe', channel: 'orderbook', depth: 999 });
      await waitFor(() => client.messages.some((m) => m.type === 'error' && m.code === 'INVALID_DEPTH'), 2_000, 'INVALID_DEPTH');
      client.send({ op: 'subscribe', channel: 'quote' });
      await client.next('quote');
      client.send({ op: 'unsubscribe', channel: 'quote' });
      await client.next('unsubscribed');
      await new Promise((resolve) => setTimeout(resolve, 150));
      const mark = client.messages.length;
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(client.messages.slice(mark).filter((m) => m.type === 'quote').length, 0);
    } finally {
      client.close();
    }
  });

  it('closes a connection that keeps sending invalid messages', async () => {
    const client = await TestWsClient.connect(stack.wsUrl);
    for (let i = 0; i < 8; i++) client.send({ op: 'nonsense' });
    await waitFor(() => client.closed, 2_000, 'policy close');
    assert.equal(client.closed?.code, 1008);
  });

  it('rejects bad handshakes, unknown paths and foreign browser origins', async () => {
    assert.equal(await rawUpgrade(stack.port, '/ws'), 101, 'native apps send no Origin and are accepted');
    assert.equal(await rawUpgrade(stack.port, '/ws', { Origin: 'https://app.veltrix.example' }), 101);
    assert.equal(await rawUpgrade(stack.port, '/ws', { Origin: 'https://evil.example' }), 403);
    assert.equal(await rawUpgrade(stack.port, '/other'), 404);
    assert.equal(await rawUpgrade(stack.port, '/ws', { 'Sec-WebSocket-Key': 'bad' }), 400);
    assert.equal(await rawUpgrade(stack.port, '/ws', { 'Sec-WebSocket-Version': '8' }), 400);
  });

  it('limits connections per IP', async () => {
    const limited = await extraStack({ WS_MAX_CONNECTIONS_PER_IP: '2' });
    const a = await TestWsClient.connect(limited.wsUrl);
    const b = await TestWsClient.connect(limited.wsUrl);
    assert.equal(await rawUpgrade(limited.port, '/ws'), 429);
    a.close();
    await waitFor(() => limited.app.wsApi.clientCount === 1, 2_000, 'client released');
    const c = await TestWsClient.connect(limited.wsUrl);
    b.close();
    c.close();
  });
});

describe('E2E: resilience of the market data engine', () => {
  it('stale data: quotes and orders are refused, clients are told, and it recovers', async () => {
    const { auth } = await register(stack);
    const client = await TestWsClient.connect(stack.wsUrl);
    try {
      client.send({ op: 'subscribe', channel: 'quote' });
      await client.next('quote');
      fake.pauseDeltas(); // connection and pongs stay up, but no market data
      const notice = await client.next('unavailable', 0, 3_000);
      assert.equal(notice.reason, 'STALE');
      assert.equal(notice.market, 'stale');
      assert.equal(notice.symbol, 'BTCUSDT');
      const quote = await http(stack, '/v1/market/quote');
      assert.equal(quote.status, 503);
      assert.equal(quote.body.error.code, 'QUOTE_UNAVAILABLE');
      assert.equal(quote.body.error.details.reason, 'STALE');
      assert.equal((await http(stack, '/ready')).status, 503);
      const order = await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: 'e2e-stale-01', side: 'BUY', quantity: '0.01' }, auth));
      assert.equal(order.status, 503);
      assert.equal(order.body.error.code, 'MARKET_DATA_UNAVAILABLE');
      const portfolio = await http(stack, '/v1/portfolio', { headers: auth });
      assert.equal(portfolio.status, 200, 'the portfolio still answers, without inventing prices');
      const mark = client.messages.length;
      fake.resumeDeltas();
      await client.next('quote', mark);
      assert.equal((await http(stack, '/v1/market/quote')).status, 200);
      const retry = await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: 'e2e-stale-01', side: 'BUY', quantity: '0.01' }, auth));
      assert.equal(retry.body.data.order.status, 'FILLED', 'the refused clientOrderId can be retried');
    } finally {
      client.close();
    }
  });

  /** Waits until exactly one fresh connection is up and streaming, so tests do not see leftovers of earlier ones. */
  async function settled(): Promise<void> {
    await waitFor(() => fake.openConnections === 1 && market(stack).getState().status === 'live', 6_000, 'single live connection');
  }

  it('sequence gap: the book is thrown away and rebuilt from a fresh snapshot', async () => {
    await settled();
    const before = market(stack).getState();
    const connectionsBefore = fake.totalConnections;
    fake.injectGap();
    await waitFor(() => market(stack).getState().resyncs > before.resyncs, 3_000, 'resync');
    await waitFor(() => fake.totalConnections > connectionsBefore, 3_000, 'reconnect for a new snapshot');
    await waitLive(stack);
    assert.equal((await http(stack, '/v1/market/quote')).body.data.bid, '59940');
  });

  it('dropped connection: reconnects with backoff and resynchronises', async () => {
    await settled();
    const reconnectsBefore = market(stack).getState().reconnects;
    const connectionsBefore = fake.totalConnections;
    fake.dropAll();
    await waitFor(() => market(stack).getState().status !== 'live', 2_000, 'disconnect seen');
    assert.equal(market(stack).getState().synced, false, 'the old book is discarded at once');
    await waitFor(() => fake.totalConnections > connectionsBefore, 3_000, 'new connection');
    await settled();
    assert.ok(market(stack).getState().reconnects > reconnectsBefore);
    assert.equal((await http(stack, '/v1/market/quote')).status, 200);
  });

  it('dead connection (no data, no pongs): detected by the heartbeat and replaced', async () => {
    await settled();
    const connectionsBefore = fake.totalConnections;
    const started = Date.now();
    fake.setSilent(true);
    await waitFor(() => market(stack).getState().status === 'stale', 2_000, 'stale while silent');
    await waitFor(() => fake.totalConnections > connectionsBefore, 6_000, 'heartbeat timeout reconnect');
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 2_000, `reconnect must come from the 2.5 s heartbeat timeout, came after ${elapsed} ms`);
    fake.setSilent(false);
    await settled();
    assert.equal((await http(stack, '/v1/market/quote')).status, 200);
  });
});

describe('E2E: rate limits', () => {
  it('limits request rate per IP with Retry-After', async () => {
    const s = await extraStack({ RATE_LIMIT_BURST: '3', RATE_LIMIT_PER_SEC: '1' });
    const statuses = [];
    for (let i = 0; i < 4; i++) statuses.push((await http(s, '/health')).status);
    assert.deepEqual(statuses, [200, 200, 200, 429]);
    const limited = await http(s, '/health');
    assert.equal(limited.body.error.code, 'RATE_LIMITED');
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  });

  it('limits order rate per user and sign-up/sign-in attempts per IP', async () => {
    const s = await extraStack({ ORDER_RATE_LIMIT_BURST: '2', ORDER_RATE_LIMIT_PER_SEC: '1', AUTH_RATE_LIMIT_BURST: '2', AUTH_RATE_LIMIT_PER_MIN: '1' });
    await waitLive(s);
    const a = await register(s);
    await register(s);
    const third = await http(s, '/v1/auth/register', jsonPost({ email: 'third@example.com', password: 'test-pass-1' }));
    assert.equal(third.status, 429);
    const codes = [];
    for (let i = 0; i < 3; i++) {
      codes.push((await http(s, '/v1/demo/orders', jsonPost({ clientOrderId: `e2e-rl-${String(i).padStart(4, '0')}`, side: 'BUY', quantity: '0.001' }, a.auth))).status);
    }
    assert.deepEqual(codes, [201, 201, 429]);
  });
});
