import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { subscribeSpotMarket } from '../spotMarketStream';
import type { SpotStreamState } from '../spotMarketStream';
import type { SocketLike } from '../marketStream';

class FakeSocket implements SocketLike {
  onopen: SocketLike['onopen'] = null;
  onmessage: SocketLike['onmessage'] = null;
  onclose: SocketLike['onclose'] = null;
  onerror: SocketLike['onerror'] = null;
  readonly sent: unknown[] = [];
  closed = false;
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.closed = true; }
  open() { this.onopen?.({}); }
  message(value: unknown) { this.onmessage?.({ data: JSON.stringify(value) }); }
}

const book = (sequence: string, symbol = 'ETHUSDT') => ({
  symbol, sequence, bids: [{ price: '2000.01', quantity: '0.001' }], asks: [], serverTime: 1796238244000,
});
const event = (previousSequence: string, sequence: string, symbol = 'ETHUSDT', kind = 'book') => ({
  type: 'spot_market_event', previousSequence, data: { kind, symbol, sequence, id: '5', price: '2000.01',
    quantity: '0.001', takerSide: 'BUY', executedAt: 1796238244000 },
});
function setup() {
  const sockets: FakeSocket[] = [];
  const states: SpotStreamState[] = [];
  let refreshes = 0;
  const stop = subscribeSpotMarket({
    url: 'ws://127.0.0.1:1/ws', symbol: 'ETHUSDT',
    socketFactory: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; },
    onState: state => states.push(state),
    onHistoryChanged: () => { refreshes++; },
    reconnectBaseMs: 5, reconnectMaxMs: 10,
  });
  return { sockets, states, stop, refreshes: () => refreshes };
}
async function waitFor(test: () => boolean) {
  for (let i = 0; i < 100; i++) { if (test()) return; await sleep(5); }
  assert.fail('Timed out');
}

test('own Spot stream accepts exact cursors, ahead-of-cursor books and trade refreshes', () => {
  const { sockets, states, stop, refreshes } = setup();
  try {
    const socket = sockets[0]!;
    socket.open();
    assert.deepEqual(socket.sent, [{ op: 'subscribe', channel: 'spot_market', symbol: 'ETHUSDT' }]);
    socket.message({ type: 'spot_market_snapshot', data: book('9007199254740993') });
    socket.message(event('9007199254740993', '9007199254740994'));
    socket.message({ type: 'spot_market_book', data: book('9007199254740996') });
    socket.message(event('9007199254740994', '9007199254740995', 'ETHUSDT', 'trade'));
    socket.message(event('9007199254740995', '9007199254740996'));
    socket.message({ type: 'spot_market_book', data: book('9007199254740996') });
    assert.equal(states.at(-1)?.book?.sequence, '9007199254740996');
    assert.equal(refreshes(), 2);
  } finally { stop(); }
});

test('gap hides the stale book, reconnects from a new snapshot, ignores obsolete socket callbacks', async () => {
  const { sockets, states, stop, refreshes } = setup();
  try {
    const first = sockets[0]!;
    first.open();
    first.message({ type: 'spot_market_snapshot', data: book('4') });
    const late = first.onmessage!;
    first.message(event('4', '6'));
    assert.deepEqual(states.at(-1), { status: 'reconnecting', book: null });
    assert.equal(first.closed, true);
    await waitFor(() => sockets.length === 2);
    const renewed = sockets[1]!;
    renewed.open();
    renewed.message({ type: 'spot_market_snapshot', data: book('8') });
    late({ data: JSON.stringify({ type: 'spot_market_book', data: book('9', 'BTCUSDT') }) });
    assert.equal(states.at(-1)?.book?.sequence, '8');
    assert.equal(refreshes(), 2);
    stop();
    const before = states.length;
    renewed.message({ type: 'spot_market_book', data: book('99') });
    await sleep(20);
    assert.equal(sockets.length, 2);
    assert.equal(states.length, before);
  } finally { stop(); }
});

test('wrong-symbol payload and regressing book version fail closed', async () => {
  const { sockets, states, stop } = setup();
  try {
    sockets[0]!.open();
    sockets[0]!.message({ type: 'spot_market_snapshot', data: book('1', 'BTCUSDT') });
    assert.deepEqual(states.at(-1), { status: 'reconnecting', book: null });
    await waitFor(() => sockets.length === 2);
    sockets[1]!.open();
    sockets[1]!.message({ type: 'spot_market_snapshot', data: book('5') });
    sockets[1]!.message({ type: 'spot_market_book', data: book('4') });
    assert.deepEqual(states.at(-1), { status: 'reconnecting', book: null });
  } finally { stop(); }
});

test('disabled market stops retrying; quiet open socket is not mistaken for a healthy market', async () => {
  const terminal = setup();
  try {
    terminal.sockets[0]!.open();
    terminal.sockets[0]!.message({ type: 'error', code: 'FEATURE_DISABLED' });
    assert.deepEqual(terminal.states.at(-1), { status: 'unavailable', book: null });
    await sleep(30);
    assert.equal(terminal.sockets.length, 1);
  } finally { terminal.stop(); }
  const sockets: FakeSocket[] = [];
  const states: SpotStreamState[] = [];
  const stop = subscribeSpotMarket({
    url: 'ws://127.0.0.1:1/ws', symbol: 'ETHUSDT', heartbeatMs: 5, timeoutMs: 20, reconnectBaseMs: 5,
    onState: state => states.push(state), onHistoryChanged: () => {},
    socketFactory: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; },
  });
  try {
    sockets[0]!.open();
    sockets[0]!.message({ type: 'spot_market_snapshot', data: book('0') });
    await waitFor(() => sockets.length > 1);
    assert.deepEqual(states.at(-1), { status: 'reconnecting', book: null });
    assert.ok(sockets[0]!.sent.some(m => JSON.stringify(m) === '{"op":"ping"}'));
  } finally { stop(); }
});
