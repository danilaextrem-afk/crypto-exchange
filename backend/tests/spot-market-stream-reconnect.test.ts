import assert from 'node:assert/strict';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { Duplex } from 'node:stream';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { ManualClock } from '../src/common/clock.ts';
import { silentLogger } from '../src/common/logger.ts';
import { Signal } from '../src/common/signal.ts';
import type { IndependentSpotBook, WsServerMessage } from '../src/contracts/api-types.ts';
import { openDatabase } from '../src/db/database.ts';
import { SandboxSpot } from '../src/exchange/sandbox-spot.ts';
import { SpotCommandQueue } from '../src/exchange/spot-command-queue.ts';
import type { MarketStatus } from '../src/market-data/market-data-service.ts';
import { WsApiServer } from '../src/websocket/ws-api-server.ts';
import { encodeFrame, FrameParser, Opcode } from '../src/websocket/ws-protocol.ts';

const instrument = { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', tickSize: '0.01', quantityStep: '0.001', minNotional: '1' };
const subscribe = { op: 'subscribe', channel: 'spot_market', symbol: instrument.symbol };

function connect(server: WsApiServer) {
  let stalled = false;
  let pendingAtClose: number | null = null;
  const messages: WsServerMessage[] = [];
  const parser = new FrameParser({ expectMasked: false, maxFramePayload: 16_384 });
  let handshake = '';
  const transport = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, done) {
      if (stalled) return; // Hold the normal write callback as a deterministic slow reader.
      if (!handshake) {
        handshake = chunk.toString('utf8');
      } else {
        for (const frame of parser.push(chunk)) {
          if (frame.opcode === Opcode.TEXT) messages.push(JSON.parse(frame.payload.toString('utf8')) as WsServerMessage);
        }
      }
      done();
    },
    destroy(error, done) {
      pendingAtClose = transport.writableLength;
      done(error);
    },
  });
  const request = new IncomingMessage(new Socket());
  request.method = 'GET';
  request.url = '/ws';
  request.headers = {
    connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13',
    'sec-websocket-key': Buffer.alloc(16, 1).toString('base64'),
  };
  server.handleUpgrade(request, transport, Buffer.alloc(0));
  assert.match(handshake, /^HTTP\/1\.1 101 /);
  assert.equal(messages.shift()?.type, 'hello');
  function send(op: unknown) {
    transport.emit('data', encodeFrame(Opcode.TEXT, Buffer.from(JSON.stringify(op)), { mask: Buffer.from([1, 2, 3, 4]) }));
  }
  return {
    messages, send,
    disconnect() { transport.destroy(); },
    stall() { stalled = true; },
    pendingAtClose() { return pendingAtClose; },
  };
}

function expectSnapshot(client: ReturnType<typeof connect>, book: IndependentSpotBook) {
  client.send(subscribe);
  assert.deepEqual(client.messages.splice(0), [
    { type: 'subscribed', channel: 'spot_market', symbol: instrument.symbol, depth: 10 },
    { type: 'spot_market_snapshot', data: book },
  ]);
}

function expectEvents(client: ReturnType<typeof connect>, fromExclusive: number, through: number) {
  const received = client.messages.splice(0);
  assert.equal(received.filter((m) => m.type === 'error').length, 0);
  const eventPairs = received.filter((m) => m.type === 'spot_market_event').map((m) => {
    assert.equal(m.data.kind, 'book');
    assert.equal(m.data.symbol, instrument.symbol);
    return [m.previousSequence, m.data.sequence];
  });
  assert.deepEqual(eventPairs, Array.from({ length: through - fromExclusive }, (_, i) =>
    [String(fromExclusive + i), String(fromExclusive + i + 1)]));
  const books = received.filter((m) => m.type === 'spot_market_book');
  assert.equal(books.length, 1, 'one current book snapshot per flush');
  return books[0]?.data;
}

function setup(t: TestContext, maxBufferedBytes = 1 << 20, maxDepth = 10, multi = false) {
  const db = openDatabase(':memory:');
  const clock = new ManualClock();
  const spot = new SandboxSpot(db, multi ? [instrument, { ...instrument, symbol: "ETHUSDT", base: "ETH" }] : instrument, () => clock.now());
  const queue = new SpotCommandQueue(db);
  spot.fund('maker');
  const server = new WsApiServer({
    config: {
      path: '/ws', maxClients: 4, maxConnectionsPerIp: 2, maxPayloadBytes: 16_384,
      allowedOrigins: [], broadcastIntervalMs: 25, pingIntervalMs: 5_000,
      maxBufferedBytes, maxDepth, messageRate: { capacity: 100, refillPerSec: 100 },
    },
    clock, logger: silentLogger, trustProxy: false, staleAfterMs: 1_000,
    markets: {
      onUpdate: new Signal<string>(), onStatus: new Signal<{ symbol: string; status: MarketStatus }>(),
      pairs: [], get: () => undefined,
    },
    spotMarket: spot,
  });
  t.after(() => { server.stop(); db.close(); });
  server.start();
  let placed = 0;
  function place(count: number) {
    for (let i = 0; i < count; i++) {
      const queued = queue.enqueue('maker', `sell-${++placed}`, {
        kind: 'place', symbol: instrument.symbol, side: 'SELL', limitPrice: '1000', quantity: '0.001', tif: 'GTC',
      });
      assert.equal(spot.settlement.processNext(), queued.sequence);
    }
    assert.equal(spot.settlement.snapshot().sequence, String(placed));
  }

  return { server, spot, clock, place, queue };
}

test('independent Spot stream reanchors after reconnect and drains each new sequence once across batches', async (t) => {
  const { server, spot, clock, place } = setup(t);
  place(2);
  const first = connect(server);
  expectSnapshot(first, spot.settlement.snapshot());
  place(1);
  clock.advance(25);
  assert.deepEqual(expectEvents(first, 2, 3), spot.settlement.snapshot());
  first.disconnect();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(server.clientCount, 0);

  place(4);
  clock.advance(25);
  assert.deepEqual(first.messages, [], 'closed transport does not receive pending books');
  const renewed = connect(server);
  const current = spot.settlement.snapshot();
  assert.equal(current.sequence, '7');
  assert.deepEqual(current.asks, [{ price: '1000', quantity: '0.007' }]);
  expectSnapshot(renewed, current);
  clock.advance(25);
  assert.deepEqual(renewed.messages, [], 'reconnect does not replay events included in its snapshot');

  place(103);
  clock.advance(25);
  expectEvents(renewed, 7, 107);
  clock.advance(25);
  assert.deepEqual(expectEvents(renewed, 107, 110), spot.settlement.snapshot());
  clock.advance(25);
  assert.deepEqual(renewed.messages, [], 'idle flush does not duplicate events');

  renewed.send({ ...subscribe, op: 'unsubscribe' });
  assert.deepEqual(renewed.messages.splice(0), [{ type: 'unsubscribed', channel: 'spot_market', symbol: instrument.symbol }]);
  place(1);
  clock.advance(25);
  assert.deepEqual(renewed.messages, [], 'unsubscribed transport does not receive a live change');
  expectSnapshot(renewed, spot.settlement.snapshot());
  place(1);
  clock.advance(25);
  assert.deepEqual(expectEvents(renewed, 111, 112), spot.settlement.snapshot());
});

test('a stalled Spot subscriber is dropped before its write queue overruns the cap', (t) => {
  const cap = 1024;
  const { server, spot, clock, place } = setup(t, cap);
  const slow = connect(server);
  const healthy = connect(server);
  expectSnapshot(slow, spot.settlement.snapshot());
  expectSnapshot(healthy, spot.settlement.snapshot());
  slow.stall();

  place(20);
  clock.advance(25);
  const pending = slow.pendingAtClose();
  assert.ok(pending !== null && pending > 0 && pending <= cap,
    `send must close before adding a frame over the cap (buffer at close: ${pending})`);
  assert.equal(server.clientCount, 1, 'healthy subscriber stays connected');
  assert.deepEqual(expectEvents(healthy, 0, 20), spot.settlement.snapshot());

  const renewed = connect(server);
  expectSnapshot(renewed, spot.settlement.snapshot());
  place(1);
  clock.advance(25);
  assert.deepEqual(expectEvents(renewed, 20, 21), spot.settlement.snapshot());
  assert.deepEqual(expectEvents(healthy, 20, 21), spot.settlement.snapshot());
});

test('a writable Spot peer may receive one depth-limited snapshot larger than its queue budget', (t) => {
  const cap = 1024;
  const { server, spot } = setup(t, cap, 40);
  // Populate a legitimate deep synthetic book while leaving the transport queue empty.
  const snapshot = spot.settlement.snapshot.bind(spot.settlement);
  const asks = Array.from({ length: 40 }, (_, i) => ({ price: String(1000 + i), quantity: '0.001' }));
  t.mock.method(spot.settlement, 'snapshot', () => ({ ...snapshot(), asks }));
  const healthy = connect(server);
  healthy.send(subscribe);
  const subscription = healthy.messages.shift();
  const data = healthy.messages.shift();
  assert.equal(subscription?.type, 'subscribed');
  assert.equal(data?.type, 'spot_market_snapshot');
  assert.equal(data.data.asks.length, 40);
  assert.ok(Buffer.byteLength(JSON.stringify(data)) > cap);
  assert.equal(server.clientCount, 1);
});

test('two markets with identical cursors never share events or snapshots; switching reanchors', (t) => {
  const { server, spot, clock, queue } = setup(t, 1 << 20, 10, true);
  const btc = connect(server);
  const eth = connect(server);
  const ethSub = { ...subscribe, symbol: 'ETHUSDT' };
  expectSnapshot(btc, spot.settlement.snapshot());
  eth.send(ethSub);
  assert.equal(eth.messages[1]?.type, 'spot_market_snapshot');
  eth.messages.length = 0;
  for (const [symbol, price] of [['BTCUSDT', '1000'], ['ETHUSDT', '2000']] as const) {
    queue.enqueue('maker', symbol, { kind: 'place', symbol, side: 'SELL', limitPrice: price, quantity: '0.001', tif: 'GTC' });
  }
  spot.processBatch();
  clock.advance(25);
  for (const [client, symbol, price] of [[btc, 'BTCUSDT', '1000'], [eth, 'ETHUSDT', '2000']] as const) {
    const event = client.messages.find((m) => m.type === 'spot_market_event');
    const book = client.messages.find((m) => m.type === 'spot_market_book');
    assert.equal(event?.data.symbol, symbol);
    assert.equal(event?.previousSequence, '0');
    assert.equal(event?.data.sequence, '1');
    assert.equal(book?.data.symbol, symbol);
    assert.deepEqual(book?.data.asks, [{ price, quantity: '0.001' }]);
    client.messages.length = 0;
  }
  btc.send(ethSub);
  assert.deepEqual(btc.messages.at(-1), { type: 'spot_market_snapshot', data: spot.getSettlement('ETHUSDT').snapshot() });
  btc.messages.length = 0;
  btc.send({ ...subscribe, op: 'unsubscribe' });
  btc.messages.length = 0;
  queue.enqueue('maker', 'next-eth', { kind: 'place', symbol: 'ETHUSDT', side: 'SELL', limitPrice: '2000', quantity: '0.001', tif: 'GTC' });
  spot.processBatch();
  clock.advance(25);
  assert.deepEqual(btc.messages, eth.messages);
  assert.equal(btc.messages.find((m) => m.type === 'spot_market_event')?.previousSequence, '1');
});
