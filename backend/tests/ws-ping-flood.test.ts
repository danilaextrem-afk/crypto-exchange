/** A client that floods PING frames and never reads the PONGs must be dropped like any other slow consumer. */
import assert from 'node:assert/strict';
import { Duplex } from 'node:stream';
import { describe, it } from 'node:test';
import { systemClock } from '../src/common/clock.ts';
import { createLogger } from '../src/common/logger.ts';
import { encodeFrame, Opcode } from '../src/websocket/ws-protocol.ts';
import { WsConnection } from '../src/websocket/ws-connection.ts';

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const MASK = Buffer.from([1, 2, 3, 4]);
const ping = (size: number) => encodeFrame(Opcode.PING, Buffer.alloc(size, 7), { mask: MASK });

function open(maxBufferedBytes: number) {
  // The client's side: frames arrive through push(); nothing the server writes is ever consumed (a client that stopped reading).
  const socket = new Duplex({ read() {}, write() {}, highWaterMark: 1024 });
  const conn = new WsConnection(socket, { maxMessageBytes: 4096, maxBufferedBytes, clock: systemClock, logger: createLogger({ level: 'error', sink: () => undefined }), onMessage: () => undefined, onClose: () => undefined });
  return { send: (data: Buffer) => socket.push(data), conn };
}

describe('WebSocket PING flood', () => {
  it('a normal ping is answered with a pong', async () => {
    const { send, conn } = open(64 * 1024);
    send(ping(10));
    await tick();
    assert.equal(conn.isOpen, true);
    assert.equal(conn.bufferedBytes, 12, 'one pong: 2 header bytes + 10 payload');
  });

  it('an unread flood of pings closes the connection instead of growing the write buffer without limit', async () => {
    const max = 64 * 1024;
    const { send, conn } = open(max);
    const chunk = Buffer.concat(Array.from({ length: 200 }, () => ping(125)));
    for (let i = 0; i < 400 && conn.isOpen; i++) {
      send(chunk); // up to 80 000 pings ≈ 10 MB of pongs
      await tick();
    }
    assert.equal(conn.isOpen, false, `still open with ${conn.bufferedBytes} bytes buffered`);
    assert.ok(conn.bufferedBytes < max * 4, `buffer grew to ${conn.bufferedBytes}`);
  });
});
