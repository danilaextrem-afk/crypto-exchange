import { randomUUID } from 'node:crypto';
import type { Duplex } from 'node:stream';
import type { Clock } from '../common/clock.ts';
import type { Logger } from '../common/logger.ts';
import { CloseCode, encodeClose, encodeFrame, FrameParser, Opcode, WsProtocolError } from './ws-protocol.ts';
import type { Frame } from './ws-protocol.ts';

export interface WsConnectionOptions {
  readonly maxMessageBytes: number;
  /** A peer that does not read fast enough is disconnected instead of buffering without limit. */
  readonly maxBufferedBytes: number;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly onMessage: (text: string) => void;
  readonly onClose: (info: { code: number; reason: string }) => void;
}

type ConnectionState = 'open' | 'closing' | 'closed';

const CLOSE_TIMEOUT_MS = 3_000;
/** Fragments of one message. Empty fragments add no bytes, so the byte limit alone does not bound the list. */
const MAX_FRAGMENTS = 64;

/** One server-side WebSocket connection on top of an already upgraded socket. */
export class WsConnection {
  readonly id: string = randomUUID();
  private state: ConnectionState = 'open';
  private readonly socket: Duplex;
  private readonly options: WsConnectionOptions;
  private readonly parser: FrameParser;
  private readonly decoder = new TextDecoder('utf-8', { fatal: true });
  private fragments: Buffer[] | null = null;
  private fragmentOpcode = 0;
  private fragmentBytes = 0;
  private awaitingPong = false;
  private closeTimer: unknown = null;
  private closeInfo = { code: CloseCode.GOING_AWAY as number, reason: 'connection lost' };
  private closedNotified = false;

  constructor(socket: Duplex, options: WsConnectionOptions, head?: Buffer) {
    this.socket = socket;
    this.options = options;
    this.parser = new FrameParser({ expectMasked: true, maxFramePayload: options.maxMessageBytes });
    const maybeNoDelay = socket as Duplex & { setNoDelay?: (on: boolean) => void };
    maybeNoDelay.setNoDelay?.(true);
    socket.on('data', (chunk: Buffer) => this.handleData(chunk));
    socket.on('error', (error: Error) => {
      options.logger.debug('WebSocket socket error', { error, connectionId: this.id });
      socket.destroy();
    });
    socket.on('close', () => this.finish());
    if (head !== undefined && head.length > 0) this.handleData(head);
  }

  private isClosed(): boolean {
    return this.state === 'closed';
  }

  get isOpen(): boolean {
    return this.state === 'open';
  }

  get bufferedBytes(): number {
    return this.socket.writableLength;
  }

  /** Sends a text message. Returns false if the connection is not open or was dropped as too slow. */
  send(text: string): boolean {
    if (this.state !== 'open') return false;
    if (this.dropIfSlow()) return false;
    return this.write(encodeFrame(Opcode.TEXT, Buffer.from(text, 'utf8')));
  }

  /** A peer that does not read what we write is cut off once the unsent bytes pass the limit. */
  private dropIfSlow(): boolean {
    if (this.socket.writableLength <= this.options.maxBufferedBytes) return false;
    this.options.logger.warn('Dropping slow WebSocket client', { connectionId: this.id, buffered: this.socket.writableLength });
    this.closeInfo = { code: CloseCode.POLICY_VIOLATION, reason: 'slow consumer' };
    this.terminate();
    return true;
  }

  /** Sends a ping. If the previous ping was never answered, the peer is considered dead. */
  ping(): void {
    if (this.state !== 'open') return;
    if (this.awaitingPong) {
      this.closeInfo = { code: CloseCode.GOING_AWAY, reason: 'ping timeout' };
      this.terminate();
      return;
    }
    this.awaitingPong = true;
    this.write(encodeFrame(Opcode.PING, Buffer.alloc(0)));
  }

  close(code: number = CloseCode.NORMAL, reason = ''): void {
    if (this.state !== 'open') return;
    this.state = 'closing';
    this.closeInfo = { code, reason };
    this.write(encodeClose(code, reason));
    this.closeTimer = this.options.clock.setTimeout(() => this.terminate(), CLOSE_TIMEOUT_MS);
  }

  terminate(): void {
    this.socket.destroy();
    this.finish();
  }

  private write(data: Buffer): boolean {
    try {
      this.socket.write(data);
      return true;
    } catch {
      this.terminate();
      return false;
    }
  }

  private handleData(chunk: Buffer): void {
    if (this.state === 'closed') return;
    let frames: Frame[];
    try {
      frames = this.parser.push(chunk);
    } catch (error) {
      this.failWith(error);
      return;
    }
    for (const frame of frames) {
      if (this.isClosed()) return;
      try {
        this.handleFrame(frame);
      } catch (error) {
        this.failWith(error);
        return;
      }
    }
  }

  private failWith(error: unknown): void {
    if (error instanceof WsProtocolError) {
      this.options.logger.debug('WebSocket protocol error', { connectionId: this.id, reason: error.message });
      this.close(error.closeCode, error.message);
      // A peer that violates the protocol does not get to finish a graceful close.
      this.socket.end();
      return;
    }
    this.options.logger.error('WebSocket handler error', { connectionId: this.id, error });
    this.close(CloseCode.INTERNAL_ERROR, 'internal error');
  }

  private handleFrame(frame: Frame): void {
    switch (frame.opcode) {
      case Opcode.PING:
        // A flood of PINGs from a client that never reads the PONGs must not grow our write buffer without limit.
        if (this.state === 'open' && !this.dropIfSlow()) this.write(encodeFrame(Opcode.PONG, frame.payload));
        return;
      case Opcode.PONG:
        this.awaitingPong = false;
        return;
      case Opcode.CLOSE: {
        const code = frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : CloseCode.NORMAL;
        if (this.state === 'open') {
          this.state = 'closing';
          this.write(encodeClose(CloseCode.NORMAL));
        }
        this.closeInfo = { code, reason: 'closed by peer' };
        this.socket.end();
        return;
      }
      case Opcode.TEXT:
      case Opcode.BINARY:
        if (this.fragments !== null) throw new WsProtocolError(CloseCode.PROTOCOL_ERROR, 'Expected a continuation frame');
        if (frame.fin) {
          this.deliver(frame.opcode, frame.payload);
          return;
        }
        this.fragments = [frame.payload];
        this.fragmentOpcode = frame.opcode;
        this.fragmentBytes = frame.payload.length;
        return;
      case Opcode.CONTINUATION: {
        if (this.fragments === null) throw new WsProtocolError(CloseCode.PROTOCOL_ERROR, 'Unexpected continuation frame');
        this.fragmentBytes += frame.payload.length;
        if (this.fragments.length >= MAX_FRAGMENTS) throw new WsProtocolError(CloseCode.POLICY_VIOLATION, 'Too many fragments');
        if (this.fragmentBytes > this.options.maxMessageBytes) throw new WsProtocolError(CloseCode.MESSAGE_TOO_BIG, 'Message too large');
        this.fragments.push(frame.payload);
        if (frame.fin) {
          const payload = Buffer.concat(this.fragments);
          this.fragments = null;
          this.deliver(this.fragmentOpcode, payload);
        }
        return;
      }
      default:
        throw new WsProtocolError(CloseCode.PROTOCOL_ERROR, 'Unknown opcode');
    }
  }

  private deliver(opcode: number, payload: Buffer): void {
    if (this.state !== 'open') return;
    if (opcode === Opcode.BINARY) throw new WsProtocolError(CloseCode.UNSUPPORTED_DATA, 'Binary messages are not supported');
    let text: string;
    try {
      text = this.decoder.decode(payload);
    } catch {
      throw new WsProtocolError(CloseCode.INVALID_PAYLOAD, 'Invalid UTF-8');
    }
    this.options.onMessage(text);
  }

  private finish(): void {
    if (this.state !== 'closed') this.state = 'closed';
    if (this.closeTimer !== null) {
      this.options.clock.clearTimeout(this.closeTimer);
      this.closeTimer = null;
    }
    if (this.closedNotified) return;
    this.closedNotified = true;
    try {
      this.options.onClose(this.closeInfo);
    } catch (error) {
      this.options.logger.error('onClose handler failed', { error });
    }
  }
}
