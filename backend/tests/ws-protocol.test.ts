import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { computeAcceptKey, encodeClose, encodeFrame, FrameParser, isValidClientKey, Opcode, WsProtocolError } from '../src/websocket/ws-protocol.ts';

const MASK = Buffer.from([1, 2, 3, 4]);

function masked(opcode: number, text: string | Buffer, fin = true): Buffer {
  return encodeFrame(opcode, typeof text === 'string' ? Buffer.from(text) : text, { fin, mask: MASK });
}

function server(max = 1024): FrameParser {
  return new FrameParser({ expectMasked: true, maxFramePayload: max });
}

function expectProtocolError(fn: () => unknown, code: number): void {
  assert.throws(fn, (error: unknown) => error instanceof WsProtocolError && error.closeCode === code);
}

describe('WebSocket handshake', () => {
  it('computes the RFC 6455 example accept key', () => {
    assert.equal(computeAcceptKey('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
  });
  it('validates client keys', () => {
    assert.equal(isValidClientKey('dGhlIHNhbXBsZSBub25jZQ=='), true);
    assert.equal(isValidClientKey('short'), false);
    assert.equal(isValidClientKey(undefined), false);
  });
});

describe('WebSocket frames', () => {
  it('parses a masked text frame', () => {
    const frames = server().push(masked(Opcode.TEXT, 'hello'));
    assert.equal(frames.length, 1);
    assert.equal(frames[0]?.opcode, Opcode.TEXT);
    assert.equal(frames[0]?.payload.toString(), 'hello');
  });

  it('handles frames split across chunks and several frames in one chunk', () => {
    const parser = server();
    const data = Buffer.concat([masked(Opcode.TEXT, 'one'), masked(Opcode.TEXT, 'two')]);
    assert.deepEqual(parser.push(data.subarray(0, 3)), []);
    const frames = parser.push(data.subarray(3));
    assert.deepEqual(frames.map((f) => f.payload.toString()), ['one', 'two']);
  });

  it('round-trips 16-bit and 64-bit payload lengths', () => {
    for (const size of [126, 65_535, 70_000]) {
      const payload = Buffer.alloc(size, 0x61);
      const frames = new FrameParser({ expectMasked: true, maxFramePayload: 100_000 }).push(masked(Opcode.TEXT, payload));
      assert.equal(frames[0]?.payload.length, size);
    }
  });

  it('server frames are unmasked and parse on the client side', () => {
    const frames = new FrameParser({ expectMasked: false, maxFramePayload: 1024 }).push(encodeFrame(Opcode.TEXT, Buffer.from('srv')));
    assert.equal(frames[0]?.payload.toString(), 'srv');
  });

  it('rejects unmasked client frames', () => {
    expectProtocolError(() => server().push(encodeFrame(Opcode.TEXT, Buffer.from('x'))), 1002);
  });

  it('rejects oversized frames from the header alone', () => {
    const header = Buffer.from([0x81, 0xff, 0, 0, 0, 0, 0, 0x10, 0, 0]); // 1 MiB declared, nothing sent
    expectProtocolError(() => server(1024).push(header), 1009);
    const hugeHigh = Buffer.from([0x81, 0xff, 0, 0, 0, 1, 0, 0, 0, 0]);
    expectProtocolError(() => server(1024).push(hugeHigh), 1009);
  });

  it('rejects reserved bits, unknown opcodes and bad control frames', () => {
    const rsv = masked(Opcode.TEXT, 'x');
    rsv[0] = (rsv[0] ?? 0) | 0x40;
    expectProtocolError(() => server().push(rsv), 1002);
    const unknown = masked(Opcode.TEXT, 'x');
    unknown[0] = 0x83;
    expectProtocolError(() => server().push(unknown), 1002);
    expectProtocolError(() => server().push(masked(Opcode.PING, 'x', false)), 1002);
    expectProtocolError(() => server(1024).push(masked(Opcode.PING, Buffer.alloc(126))), 1002);
  });

  it('encodes close frames with a code', () => {
    const frame = encodeClose(1008, 'policy');
    assert.equal(frame[0], 0x88);
    assert.equal(frame.readUInt16BE(2), 1008);
  });
});
