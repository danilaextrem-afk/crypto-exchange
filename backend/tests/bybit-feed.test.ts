import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ManualClock } from '../src/common/clock.ts';
import { silentLogger } from '../src/common/logger.ts';
import { BybitFeed } from '../src/market-data/bybit-feed.ts';
import type { BybitFeedOptions } from '../src/market-data/bybit-feed.ts';
import type { OrderBookMessage } from '../src/market-data/bybit-protocol.ts';
import { DEFAULT_ASKS, DEFAULT_BIDS, FakeSockets, snapshotMsg, TOPIC } from './fakes.ts';

function setup(overrides: Partial<BybitFeedOptions> = {}) {
  const clock = new ManualClock();
  const sockets = new FakeSockets();
  const events: string[] = [];
  const books: OrderBookMessage[] = [];
  const feed = new BybitFeed({
    url: 'wss://test.invalid',
    topic: TOPIC,
    symbol: 'BTCUSDT',
    clock,
    logger: silentLogger,
    wsFactory: sockets.factory,
    heartbeatIntervalMs: 1000,
    heartbeatTimeoutMs: 3500,
    subscribeTimeoutMs: 2000,
    reconnect: { baseMs: 1000, maxMs: 8000, jitter: 'none' },
    stableConnectionMs: 10_000,
    handlers: {
      onOpen: () => events.push('open'),
      onOrderBook: (message) => books.push(message),
      onDisconnected: (info) => events.push(`disc:${info.reason}:${info.retryInMs}`),
      onInvalidMessage: (reason) => events.push(`invalid:${reason}`),
    },
    ...overrides,
  });
  return { clock, sockets, events, books, feed };
}

const PONG = '{"success":true,"ret_msg":"pong","conn_id":"c","op":"ping"}';

describe('BybitFeed connection lifecycle', () => {
  it('connects, then subscribes to the order book topic once the socket is open', () => {
    const { feed, sockets, events } = setup();
    feed.start();
    assert.equal(sockets.instances.length, 1);
    assert.equal(feed.getInfo().state, 'connecting');
    assert.deepEqual(sockets.last.sent, []);
    sockets.last.open();
    assert.equal(feed.getInfo().state, 'subscribing');
    assert.deepEqual(JSON.parse(sockets.last.sent[0] ?? '{}'), { op: 'subscribe', args: [TOPIC] });
    assert.deepEqual(events, ['open']);
  });

  it('does not open a second connection when started twice', () => {
    const { feed, sockets } = setup();
    feed.start();
    feed.start();
    assert.equal(sockets.instances.length, 1);
  });

  it('switches to streaming on the first order book message and forwards it', () => {
    const { feed, sockets, books, clock } = setup();
    feed.start();
    sockets.last.open();
    sockets.last.receive(snapshotMsg(10, DEFAULT_BIDS, DEFAULT_ASKS));
    assert.equal(feed.getInfo().state, 'streaming');
    assert.equal(books.length, 1);
    assert.equal(books[0]?.type, 'snapshot');
    // the subscribe timeout must be disarmed
    clock.advance(2500);
    assert.equal(sockets.instances.length, 1);
  });

  it('sends application-level pings on the heartbeat interval', () => {
    const { feed, sockets, clock } = setup();
    feed.start();
    sockets.last.open();
    sockets.last.receive(snapshotMsg(10, DEFAULT_BIDS, DEFAULT_ASKS));
    clock.advance(1000);
    clock.advance(1000);
    assert.deepEqual(sockets.last.sentOps(), ['subscribe', 'ping', 'ping']);
  });

  it('keeps the connection while pongs keep arriving', () => {
    const { feed, sockets, clock, events } = setup();
    feed.start();
    sockets.last.open();
    sockets.last.receive(snapshotMsg(10, DEFAULT_BIDS, DEFAULT_ASKS));
    for (let i = 0; i < 20; i++) {
      clock.advance(1000);
      sockets.last.receive(PONG);
    }
    assert.equal(sockets.instances.length, 1);
    assert.deepEqual(events, ['open']);
  });

  it('drops and reconnects a connection that goes silent (heartbeat timeout)', () => {
    const { feed, sockets, clock, events } = setup();
    feed.start();
    const first = sockets.last;
    first.open();
    first.receive(snapshotMsg(10, DEFAULT_BIDS, DEFAULT_ASKS));
    clock.advance(4000); // > 3500 ms without any message
    assert.deepEqual(events, ['open', 'disc:heartbeat_timeout:1000']);
    assert.deepEqual(first.closeCalls, [1000], 'the dead socket is closed, not waited for');
    assert.equal(sockets.instances.length, 1);
    clock.advance(1000);
    assert.equal(sockets.instances.length, 2, 'reconnected after the backoff delay');
  });

  it('reconnects when no order book data arrives after subscribing', () => {
    const { feed, sockets, clock, events } = setup();
    feed.start();
    sockets.last.open();
    sockets.last.receive(PONG); // pongs do not count as market data
    clock.advance(2000);
    assert.ok(events.includes('disc:subscribe_timeout:1000'));
    assert.equal(feed.getInfo().state, 'backoff');
  });

  it('reconnects when Bybit rejects the subscription', () => {
    const { feed, sockets, events } = setup();
    feed.start();
    sockets.last.open();
    sockets.last.receive('{"success":false,"ret_msg":"error:handler not found","op":"subscribe"}');
    assert.ok(events.includes('disc:subscribe_rejected:1000'));
  });

  it('reconnects after the server closes the socket', () => {
    const { feed, sockets, clock, events } = setup();
    feed.start();
    sockets.last.open();
    sockets.last.serverClose();
    assert.deepEqual(events, ['open', 'disc:socket_closed:1000']);
    clock.advance(1000);
    assert.equal(sockets.instances.length, 2);
    assert.equal(feed.getInfo().reconnects, 1);
  });

  it('uses exponential backoff capped at the maximum', () => {
    const { feed, sockets, clock, events } = setup();
    feed.start();
    for (const expected of [1000, 2000, 4000, 8000, 8000]) {
      const before = sockets.instances.length;
      sockets.last.serverClose();
      assert.ok(events.includes(`disc:socket_closed:${expected}`), `expected delay ${expected}`);
      clock.advance(expected - 1);
      assert.equal(sockets.instances.length, before, 'must not reconnect early');
      clock.advance(1);
      assert.equal(sockets.instances.length, before + 1);
    }
    assert.ok(feed.getInfo().attempt >= 5);
  });

  it('applies jitter inside the documented bounds', () => {
    for (const [random, expected] of [[0, 500], [1, 1000]] as const) {
      const clock = new ManualClock(1_700_000_000_000, random);
      const sockets = new FakeSockets();
      const events: string[] = [];
      const feed = new BybitFeed({
        url: 'wss://x', topic: TOPIC, symbol: 'BTCUSDT', clock, logger: silentLogger, wsFactory: sockets.factory,
        heartbeatIntervalMs: 1000, heartbeatTimeoutMs: 3500, subscribeTimeoutMs: 2000, stableConnectionMs: 10_000,
        reconnect: { baseMs: 1000, maxMs: 8000, jitter: 'equal' },
        handlers: { onOpen: () => {}, onOrderBook: () => {}, onInvalidMessage: () => {}, onDisconnected: (i) => events.push(String(i.retryInMs)) },
      });
      feed.start();
      sockets.last.serverClose();
      assert.deepEqual(events, [String(expected)]);
    }
  });

  it('resets the backoff after a connection that stayed up long enough', () => {
    const { feed, sockets, clock, events } = setup({ heartbeatTimeoutMs: 60_000 });
    feed.start();
    sockets.last.serverClose(); // 1000
    clock.advance(1000);
    sockets.last.serverClose(); // 2000
    clock.advance(2000);
    sockets.last.open();
    sockets.last.receive(snapshotMsg(1, DEFAULT_BIDS, DEFAULT_ASKS));
    clock.advance(10_000); // stable
    sockets.last.serverClose();
    assert.equal(events[events.length - 1], 'disc:socket_closed:1000');
  });

  it('does not reset the backoff after a short-lived connection', () => {
    const { feed, sockets, clock, events } = setup();
    feed.start();
    sockets.last.open();
    sockets.last.serverClose(); // attempt 0 -> 1000
    clock.advance(1000);
    sockets.last.open();
    clock.advance(500);
    sockets.last.serverClose(); // attempt 1 -> 2000
    assert.equal(events[events.length - 1], 'disc:socket_closed:2000');
  });

  it('ignores late events from an abandoned socket', () => {
    const { feed, sockets, clock, books } = setup();
    feed.start();
    const old = sockets.last;
    old.open();
    const staleOnMessage = old.onmessage;
    const staleOnClose = old.onclose;
    old.serverClose();
    clock.advance(1000);
    assert.equal(sockets.instances.length, 2);
    sockets.last.open();
    staleOnMessage?.({ data: snapshotMsg(99, DEFAULT_BIDS, DEFAULT_ASKS) });
    staleOnClose?.({});
    assert.equal(books.length, 0);
    assert.equal(feed.getInfo().state, 'subscribing', 'the late close of the old socket must not kill the new one');
  });

  it('stop() closes the socket and cancels any reconnect', () => {
    const { feed, sockets, clock } = setup();
    feed.start();
    sockets.last.open();
    const first = sockets.last;
    sockets.last.serverClose();
    feed.stop();
    clock.advance(100_000);
    assert.equal(sockets.instances.length, 1);
    assert.equal(feed.getInfo().state, 'stopped');
    assert.equal(first.readyState, 3);
    assert.equal(clock.pendingTimers(), 0);
  });

  it('stop() while connected closes the live socket', () => {
    const { feed, sockets, clock } = setup();
    feed.start();
    sockets.last.open();
    feed.stop();
    assert.deepEqual(sockets.last.closeCalls, [1000]);
    assert.equal(clock.pendingTimers(), 0);
  });

  it('resync() drops the connection and reconnects for a fresh snapshot', () => {
    const { feed, sockets, clock, events } = setup();
    feed.start();
    sockets.last.open();
    sockets.last.receive(snapshotMsg(10, DEFAULT_BIDS, DEFAULT_ASKS));
    feed.resync('gap');
    assert.ok(events.includes('disc:resync:gap:1000'));
    clock.advance(1000);
    assert.equal(sockets.instances.length, 2);
  });

  it('resync() is a no-op while not connected', () => {
    const { feed, events } = setup();
    feed.resync('gap');
    assert.deepEqual(events, []);
  });

  it('abandons a socket that never opens (connect timeout) and retries', () => {
    const { feed, sockets, clock, events } = setup();
    feed.start();
    const stuck = sockets.last;
    clock.advance(1999);
    assert.deepEqual(events, []);
    clock.advance(1);
    assert.deepEqual(events, ['disc:connect_timeout:1000']);
    assert.deepEqual(stuck.closeCalls, [1000]);
    clock.advance(1000);
    assert.equal(sockets.instances.length, 2);
  });

  it('a socket error triggers one reconnect, even if the close event never comes', () => {
    const { feed, sockets, clock, events } = setup();
    feed.start();
    const failing = sockets.last;
    failing.open();
    failing.fail();
    assert.deepEqual(events, ['open', 'disc:socket_error:1000']);
    failing.serverClose(); // late close of the abandoned socket must not count twice
    assert.equal(events.length, 2);
    clock.advance(1000);
    assert.equal(sockets.instances.length, 2);
    assert.equal(feed.getInfo().reconnects, 1);
  });

  it('retries when the socket cannot even be created', () => {
    const { feed, sockets, clock, events } = setup();
    sockets.failNext = true;
    feed.start();
    assert.equal(feed.getInfo().state, 'backoff');
    assert.deepEqual(events, ['disc:connect_failed:1000']);
    clock.advance(1000);
    assert.equal(sockets.instances.length, 1);
  });

  it('reports binary and malformed messages as invalid', () => {
    const { feed, sockets, events } = setup();
    feed.start();
    sockets.last.open();
    sockets.last.receive(new ArrayBuffer(4));
    sockets.last.receive('not json');
    assert.deepEqual(events.slice(1), ['invalid:binary or non-text message', 'invalid:not valid JSON']);
  });

  it('survives a throwing handler', () => {
    const { sockets, clock } = setup();
    const feed = new BybitFeed({
      url: 'wss://x', topic: TOPIC, symbol: 'BTCUSDT', clock: new ManualClock(), logger: silentLogger, wsFactory: sockets.factory,
      heartbeatIntervalMs: 1000, heartbeatTimeoutMs: 3500, subscribeTimeoutMs: 2000, stableConnectionMs: 10_000,
      reconnect: { baseMs: 1000, maxMs: 8000, jitter: 'none' },
      handlers: { onOpen: () => {}, onOrderBook: () => { throw new Error('handler bug'); }, onInvalidMessage: () => {}, onDisconnected: () => {} },
    });
    void clock;
    feed.start();
    sockets.last.open();
    sockets.last.receive(snapshotMsg(1, DEFAULT_BIDS, DEFAULT_ASKS));
    assert.equal(feed.getInfo().state, 'streaming');
  });
});
