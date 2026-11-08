/**
 * Minimal, strict RFC 6455 implementation (server side) built only on Node.js core modules.
 *
 * Supported: handshake, text frames, fragmentation, ping/pong, close, payload limits.
 * Not supported (rejected with a protocol error): extensions such as permessage-deflate (RSV bits),
 * binary messages at the API level (the connection closes them with 1003).
 */
import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export const Opcode = {
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
} as const;

const KNOWN_OPCODES = new Set<number>(Object.values(Opcode));

export const CloseCode = {
  NORMAL: 1000,
  GOING_AWAY: 1001,
  PROTOCOL_ERROR: 1002,
  UNSUPPORTED_DATA: 1003,
  INVALID_PAYLOAD: 1007,
  POLICY_VIOLATION: 1008,
  MESSAGE_TOO_BIG: 1009,
  INTERNAL_ERROR: 1011,
  TRY_AGAIN_LATER: 1013,
} as const;

export class WsProtocolError extends Error {
  readonly closeCode: number;
  constructor(closeCode: number, message: string) {
    super(message);
    this.name = 'WsProtocolError';
    this.closeCode = closeCode;
  }
}

export interface Frame {
  readonly fin: boolean;
  readonly opcode: number;
  readonly payload: Buffer;
}

export function computeAcceptKey(clientKey: string): string {
  return createHash('sha1').update(clientKey + GUID).digest('base64');
}

export function isValidClientKey(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9+/]{22}==$/.test(value) && Buffer.from(value, 'base64').length === 16;
}

function headerIncludesToken(value: string | string[] | undefined, token: string): boolean {
  const text = Array.isArray(value) ? value.join(',') : (value ?? '');
  return text
    .toLowerCase()
    .split(',')
    .map((part) => part.trim())
    .includes(token);
}

/** Writes a minimal HTTP error response on a raw upgrade socket and destroys it. */
export function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  try {
    socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(reason)}\r\n\r\n${reason}`);
  } catch {
    // ignore
  }
  socket.destroy();
}

/**
 * Validates a WebSocket upgrade request and writes the 101 response.
 * Returns false (and rejects the socket) when the request is not a valid RFC 6455 handshake.
 */
export function acceptUpgrade(req: IncomingMessage, socket: Duplex): boolean {
  const key = req.headers['sec-websocket-key'];
  const valid =
    req.method === 'GET' &&
    headerIncludesToken(req.headers.upgrade, 'websocket') &&
    headerIncludesToken(req.headers.connection, 'upgrade') &&
    req.headers['sec-websocket-version'] === '13' &&
    isValidClientKey(key);
  if (!valid || typeof key !== 'string') {
    rejectUpgrade(socket, 400, 'Bad Request');
    return false;
  }
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${computeAcceptKey(key)}\r\n\r\n`,
  );
  return true;
}

/** Encodes one frame. Servers must not mask; pass `mask` only when acting as a client (tests). */
export function encodeFrame(opcode: number, payload: Buffer, options: { fin?: boolean; mask?: Buffer } = {}): Buffer {
  const fin = options.fin ?? true;
  const mask = options.mask;
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.alloc(2);
    header[1] = length;
  } else if (length < 65_536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeUInt32BE(Math.floor(length / 2 ** 32), 2);
    header.writeUInt32BE(length >>> 0, 6);
  }
  header[0] = (fin ? 0x80 : 0) | (opcode & 0x0f);
  if (mask === undefined) return Buffer.concat([header, payload]);
  if (mask.length !== 4) throw new RangeError('Mask must be 4 bytes');
  header[1] = (header[1] ?? 0) | 0x80;
  const masked = Buffer.alloc(length);
  for (let i = 0; i < length; i++) masked[i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0);
  return Buffer.concat([header, mask, masked]);
}

export function encodeClose(code: number, reason = ''): Buffer {
  const reasonBytes = Buffer.from(reason, 'utf8').subarray(0, 120);
  const payload = Buffer.alloc(2 + reasonBytes.length);
  payload.writeUInt16BE(code, 0);
  reasonBytes.copy(payload, 2);
  return encodeFrame(Opcode.CLOSE, payload);
}

export interface FrameParserOptions {
  /** true for a server (client frames must be masked). */
  readonly expectMasked: boolean;
  readonly maxFramePayload: number;
}

/**
 * Incremental frame parser. Rejects oversized frames from the header alone, so an attacker can not
 * make us buffer a huge payload.
 */
export class FrameParser {
  private buffer: Buffer = Buffer.alloc(0);
  private readonly options: FrameParserOptions;

  constructor(options: FrameParserOptions) {
    this.options = options;
  }

  push(chunk: Buffer): Frame[] {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const frames: Frame[] = [];
    for (;;) {
      const buf = this.buffer;
      if (buf.length < 2) break;
      const b0 = buf[0] ?? 0;
      const b1 = buf[1] ?? 0;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      if ((b0 & 0x70) !== 0) throw new WsProtocolError(CloseCode.PROTOCOL_ERROR, 'Reserved bits set (extensions are not supported)');
      if (!KNOWN_OPCODES.has(opcode)) throw new WsProtocolError(CloseCode.PROTOCOL_ERROR, 'Unknown opcode');
      const masked = (b1 & 0x80) !== 0;
      if (masked !== this.options.expectMasked) {
        throw new WsProtocolError(CloseCode.PROTOCOL_ERROR, this.options.expectMasked ? 'Client frames must be masked' : 'Server frames must not be masked');
      }
      let length = b1 & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buf.length < 4) break;
        length = buf.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buf.length < 10) break;
        const high = buf.readUInt32BE(2);
        if (high !== 0) throw new WsProtocolError(CloseCode.MESSAGE_TOO_BIG, 'Frame too large');
        length = buf.readUInt32BE(6);
        offset = 10;
      }
      if (opcode >= 0x8 && (!fin || length > 125)) throw new WsProtocolError(CloseCode.PROTOCOL_ERROR, 'Invalid control frame');
      if (length > this.options.maxFramePayload) throw new WsProtocolError(CloseCode.MESSAGE_TOO_BIG, 'Frame too large');
      const maskLength = masked ? 4 : 0;
      const total = offset + maskLength + length;
      if (buf.length < total) break;
      const payload = Buffer.from(buf.subarray(offset + maskLength, total));
      if (masked) {
        const mask = buf.subarray(offset, offset + 4);
        for (let i = 0; i < payload.length; i++) payload[i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0);
      }
      frames.push({ fin, opcode, payload });
      this.buffer = buf.subarray(total);
    }
    return frames;
  }
}
