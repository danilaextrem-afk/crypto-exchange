/** A message split into endless empty fragments must be cut off, not accumulated in memory. */
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { systemClock } from '../src/common/clock.ts';
import { createLogger } from '../src/common/logger.ts';
import { encodeFrame, Opcode } from '../src/websocket/ws-protocol.ts';
import { WsConnection } from '../src/websocket/ws-connection.ts';

const MASK = Buffer.from([1, 2, 3, 4]);
const frame = (opcode: number, payload: string, fin: boolean) => encodeFrame(opcode, Buffer.from(payload), { fin, mask: MASK });

function open(onMessage: (t: string) => void) {
  const socket = new PassThrough();
  const closes: Array<{ code: number }> = [];
  const conn = new WsConnection(socket, { maxMessageBytes: 4096, maxBufferedBytes: 1 << 20, clock: systemClock, logger: createLogger({ level: 'error', sink: () => undefined }), onMessage, onClose: (i) => closes.push(i) });
  return { socket, conn, closes };
}

describe('WebSocket fragmentation limits', () => {
  it('a fragmented message within the limits is delivered whole', () => {
    const got: string[] = [];
    const { socket } = open((t) => got.push(t));
    socket.write(Buffer.concat([frame(Opcode.TEXT, 'he', false), frame(Opcode.CONTINUATION, 'll', false), frame(Opcode.CONTINUATION, 'o', true)]));
    assert.deepEqual(got, ['hello']);
  });

  it('endless empty continuation frames close the connection instead of piling up buffers', () => {
    const { socket, conn } = open(() => undefined);
    socket.write(frame(Opcode.TEXT, '', false));
    const chunk = Buffer.concat(Array.from({ length: 1000 }, () => frame(Opcode.CONTINUATION, '', false)));
    for (let i = 0; i < 200 && conn.isOpen; i++) socket.write(chunk);
    assert.equal(conn.isOpen, false, 'closed long before 200 000 fragments');
  });
});
