import { backoffDelay } from '../common/backoff.ts';
import type { BackoffConfig } from '../common/backoff.ts';
import type { Clock } from '../common/clock.ts';
import type { Logger } from '../common/logger.ts';
import { buildPingMessage, buildSubscribeMessage, parseBybitMessage } from './bybit-protocol.ts';
import type { OrderBookMessage } from './bybit-protocol.ts';

/** The tiny part of the WebSocket API we use. Node >= 22's global WebSocket satisfies it. */
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export const defaultWebSocketFactory: WebSocketFactory = (url) => {
  const Ctor = (globalThis as unknown as { WebSocket?: new (url: string) => WebSocketLike }).WebSocket;
  if (Ctor === undefined) throw new Error('Global WebSocket is not available (Node.js >= 22 is required)');
  return new Ctor(url);
};

const OPEN = 1;

export type FeedState = 'idle' | 'connecting' | 'subscribing' | 'streaming' | 'backoff' | 'stopped';

export interface BybitFeedHandlers {
  /** Socket opened and subscribe request sent. The book must be treated as empty from now on. */
  onOpen(): void;
  onOrderBook(message: OrderBookMessage): void;
  /** Connection lost or deliberately dropped; a reconnect is scheduled. */
  onDisconnected(info: { reason: string; retryInMs: number }): void;
  onInvalidMessage(reason: string): void;
}

export interface BybitFeedOptions {
  readonly url: string;
  readonly topic: string;
  readonly symbol: string;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly handlers: BybitFeedHandlers;
  readonly heartbeatIntervalMs: number;
  readonly heartbeatTimeoutMs: number;
  readonly subscribeTimeoutMs: number;
  /** A socket that neither opens nor fails within this time is abandoned. Defaults to subscribeTimeoutMs. */
  readonly connectTimeoutMs?: number;
  readonly reconnect: BackoffConfig;
  /** A connection that stayed up this long resets the backoff counter. */
  readonly stableConnectionMs: number;
  readonly wsFactory?: WebSocketFactory;
}

export interface FeedInfo {
  readonly state: FeedState;
  readonly attempt: number;
  readonly reconnects: number;
  readonly connectedAt: number | null;
  readonly lastMessageAt: number | null;
}

/**
 * Resilient Bybit V5 public WebSocket client.
 *  - subscribes to one order book topic;
 *  - application-level heartbeat (Bybit expects {"op":"ping"} about every 20 s);
 *  - drops and reconnects a connection that stays silent for `heartbeatTimeoutMs`;
 *  - reconnects with exponential backoff and jitter;
 *  - every socket gets a generation number, so late events from an abandoned socket are ignored.
 */
export class BybitFeed {
  private readonly options: BybitFeedOptions;
  private readonly factory: WebSocketFactory;
  private state: FeedState = 'idle';
  private ws: WebSocketLike | null = null;
  private generation = 0;
  private attempt = 0;
  private reconnectCount = 0;
  private connectedAt: number | null = null;
  private lastMessageAt: number | null = null;
  private reconnectTimer: unknown = null;
  private heartbeatTimer: unknown = null;
  private subscribeTimer: unknown = null;
  private connectTimer: unknown = null;

  constructor(options: BybitFeedOptions) {
    this.options = options;
    this.factory = options.wsFactory ?? defaultWebSocketFactory;
  }

  start(): void {
    if (this.state !== 'idle' && this.state !== 'stopped') return;
    this.connect();
  }

  stop(): void {
    this.state = 'stopped';
    if (this.reconnectTimer !== null) {
      this.options.clock.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.teardown();
  }

  /** Forces a fresh connection (and therefore a fresh snapshot), e.g. after a sequence gap. */
  resync(reason: string): void {
    if (this.state === 'connecting' || this.state === 'subscribing' || this.state === 'streaming') {
      this.disconnect(`resync:${reason}`);
    }
  }

  getInfo(): FeedInfo {
    return {
      state: this.state,
      attempt: this.attempt,
      reconnects: this.reconnectCount,
      connectedAt: this.connectedAt,
      lastMessageAt: this.lastMessageAt,
    };
  }

  private connect(): void {
    const { url, logger } = this.options;
    this.generation += 1;
    const generation = this.generation;
    this.state = 'connecting';
    let ws: WebSocketLike;
    try {
      ws = this.factory(url);
    } catch (error) {
      logger.error('Could not create WebSocket', { error });
      this.disconnect('connect_failed');
      return;
    }
    this.ws = ws;
    this.connectTimer = this.options.clock.setTimeout(() => {
      this.connectTimer = null;
      if (generation === this.generation && this.state === 'connecting') this.disconnect('connect_timeout');
    }, this.options.connectTimeoutMs ?? this.options.subscribeTimeoutMs);
    ws.onopen = () => {
      if (generation === this.generation) this.handleOpen(ws, generation);
    };
    ws.onmessage = (event) => {
      if (generation === this.generation) this.handleMessage(event.data);
    };
    ws.onclose = () => {
      if (generation === this.generation) this.disconnect('socket_closed');
    };
    ws.onerror = () => {
      // Do not wait for a close event that some failures never deliver: drop the socket and retry.
      // (No event details are logged: they may contain URLs or proxy information.)
      if (generation !== this.generation) return;
      logger.warn('WebSocket error');
      this.disconnect('socket_error');
    };
  }

  private handleOpen(ws: WebSocketLike, generation: number): void {
    const { clock, topic, logger, handlers } = this.options;
    this.state = 'subscribing';
    if (this.connectTimer !== null) {
      clock.clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    this.connectedAt = clock.now();
    this.lastMessageAt = clock.now();
    logger.info('Bybit WebSocket connected', { topic });
    try {
      handlers.onOpen();
    } catch (error) {
      logger.error('onOpen handler failed', { error });
    }
    if (!this.safeSend(ws, buildSubscribeMessage(topic))) return;
    this.subscribeTimer = clock.setTimeout(() => {
      if (generation === this.generation && this.state === 'subscribing') this.disconnect('subscribe_timeout');
    }, this.options.subscribeTimeoutMs);
    this.heartbeatTimer = clock.setInterval(() => this.heartbeat(ws, generation), this.options.heartbeatIntervalMs);
  }

  private heartbeat(ws: WebSocketLike, generation: number): void {
    if (generation !== this.generation) return;
    const { clock, heartbeatTimeoutMs } = this.options;
    if (this.lastMessageAt !== null && clock.now() - this.lastMessageAt > heartbeatTimeoutMs) {
      this.disconnect('heartbeat_timeout');
      return;
    }
    this.safeSend(ws, buildPingMessage());
  }

  private handleMessage(data: unknown): void {
    const { clock, handlers, logger, topic, symbol } = this.options;
    this.lastMessageAt = clock.now();
    if (typeof data !== 'string') {
      this.callInvalid('binary or non-text message');
      return;
    }
    const message = parseBybitMessage(data, topic, symbol);
    switch (message.kind) {
      case 'orderbook':
        if (this.state === 'subscribing') {
          this.state = 'streaming';
          if (this.subscribeTimer !== null) {
            clock.clearTimeout(this.subscribeTimer);
            this.subscribeTimer = null;
          }
        }
        try {
          handlers.onOrderBook(message);
        } catch (error) {
          logger.error('onOrderBook handler failed', { error });
        }
        return;
      case 'subscribe':
        if (message.success) logger.debug('Subscription acknowledged');
        else {
          logger.error('Subscription rejected by Bybit', { message: message.message });
          this.disconnect('subscribe_rejected');
        }
        return;
      case 'pong':
      case 'other':
        return;
      case 'invalid':
        this.callInvalid(message.reason);
        return;
    }
  }

  private callInvalid(reason: string): void {
    try {
      this.options.handlers.onInvalidMessage(reason);
    } catch (error) {
      this.options.logger.error('onInvalidMessage handler failed', { error });
    }
  }

  private safeSend(ws: WebSocketLike, text: string): boolean {
    try {
      if (ws.readyState !== OPEN) return false;
      ws.send(text);
      return true;
    } catch (error) {
      this.options.logger.warn('WebSocket send failed', { error });
      return false;
    }
  }

  /** Abandons the current socket (without waiting for its close handshake) and schedules a reconnect. */
  private disconnect(reason: string): void {
    if (this.state === 'stopped') return;
    const { clock, reconnect, logger, handlers, stableConnectionMs } = this.options;
    const wasStable = this.connectedAt !== null && clock.now() - this.connectedAt >= stableConnectionMs;
    this.teardown();
    if (wasStable) this.attempt = 0;
    const delay = backoffDelay(this.attempt, reconnect, () => clock.random());
    this.attempt += 1;
    this.reconnectCount += 1;
    this.connectedAt = null;
    this.state = 'backoff';
    logger.warn('Bybit WebSocket disconnected', { reason, retryInMs: delay, attempt: this.attempt });
    try {
      handlers.onDisconnected({ reason, retryInMs: delay });
    } catch (error) {
      logger.error('onDisconnected handler failed', { error });
    }
    this.reconnectTimer = clock.setTimeout(() => {
      this.reconnectTimer = null;
      if (this.state === 'backoff') this.connect();
    }, delay);
  }

  private teardown(): void {
    const { clock } = this.options;
    if (this.heartbeatTimer !== null) {
      clock.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.subscribeTimer !== null) {
      clock.clearTimeout(this.subscribeTimer);
      this.subscribeTimer = null;
    }
    if (this.connectTimer !== null) {
      clock.clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    this.generation += 1; // invalidates every callback of the old socket
    const ws = this.ws;
    this.ws = null;
    if (ws !== null) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onclose = null;
      ws.onerror = null;
      try {
        ws.close(1000);
      } catch {
        // already closed
      }
    }
  }
}
