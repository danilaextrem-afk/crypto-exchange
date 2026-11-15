/**
 * Bybit V5 private WebSocket (docs/live/BYBIT-INTEGRATION-REPORT.md §2.5).
 *
 *   connect → {"op":"auth","args":[apiKey, expires, HMAC("GET/realtime"+expires)]} → auth ack
 *          → {"op":"subscribe","args":["order","execution","wallet","position"]} → subscribe ack
 *          → emits {kind:'connected'}: the consumer runs a FULL REST resync and only then calls
 *            markTrusted(). Until then (and after every disconnect) the stream is NOT trusted.
 *   heartbeat: {"op":"ping"} every 20 s; a connection silent for `heartbeatTimeoutMs` is dropped.
 *   reconnect: exponential backoff with jitter; a connection that stayed up resets the counter;
 *              a failed authentication waits much longer (it will not fix itself).
 * Every socket has a generation number, so late events of an abandoned socket are ignored.
 * The URL is fixed by configuration (mainnet / testnet); no alternate hosts are ever tried.
 */
import { backoffDelay } from '../../common/backoff.ts';
import type { Clock } from '../../common/clock.ts';
import type { Logger } from '../../common/logger.ts';
import type { PrivateStream } from '../execution-venue.ts';
import type { PrivateEvent, VenueCredentials } from '../types.ts';
import { list, obj, parseExecution, parseOrder, parsePosition, parseWallet } from './parse.ts';
import { signWsAuth } from './signing.ts';

export interface WsLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export type WsFactory = (url: string) => WsLike;

const defaultFactory: WsFactory = (url) => {
  const Ctor = (globalThis as unknown as { WebSocket?: new (url: string) => WsLike }).WebSocket;
  if (Ctor === undefined) throw new Error('Global WebSocket is not available (Node.js >= 22 is required)');
  return new Ctor(url);
};

export const PRIVATE_TOPICS = ['order', 'execution', 'wallet', 'position'] as const;

export type StreamState = 'idle' | 'connecting' | 'authenticating' | 'subscribing' | 'resyncing' | 'trusted' | 'backoff' | 'stopped';

export interface PrivateStreamOptions {
  readonly url: string;
  readonly creds: VenueCredentials;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly onEvent: (event: PrivateEvent) => void;
  readonly venueNow: () => number;
  readonly wsFactory?: WsFactory;
  readonly pingIntervalMs?: number;
  readonly heartbeatTimeoutMs?: number;
  readonly stepTimeoutMs?: number;
  readonly reconnect?: { readonly baseMs: number; readonly maxMs: number };
  readonly stableAfterMs?: number;
  readonly authFailureDelayMs?: number;
}

export class BybitPrivateStream implements PrivateStream {
  private readonly o: PrivateStreamOptions;
  private readonly factory: WsFactory;
  private ws: WsLike | null = null;
  private generation = 0;
  private attempt = 0;
  private state: StreamState = 'idle';
  private timers: unknown[] = [];
  private reconnectTimer: unknown = null;
  private lastMessageAt = 0;
  private connectedAt = 0;
  reconnects = 0;

  constructor(options: PrivateStreamOptions) {
    this.o = options;
    this.factory = options.wsFactory ?? defaultFactory;
  }

  get trusted(): boolean {
    return this.state === 'trusted';
  }

  get status(): StreamState {
    return this.state;
  }

  start(): void {
    if (this.state !== 'idle' && this.state !== 'stopped') return;
    this.connect();
  }

  stop(): void {
    this.state = 'stopped';
    if (this.reconnectTimer !== null) this.o.clock.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.teardown();
  }

  /** Called by the consumer after the REST resync that follows {kind:'connected'}. */
  markTrusted(): void {
    if (this.state === 'resyncing') this.state = 'trusted';
  }

  private clearTimers(): void {
    for (const t of this.timers) {
      this.o.clock.clearTimeout(t);
      this.o.clock.clearInterval(t);
    }
    this.timers = [];
  }

  private teardown(): void {
    this.clearTimers();
    const ws = this.ws;
    this.ws = null;
    this.generation += 1;
    if (ws !== null) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onclose = null;
      ws.onerror = null;
      try {
        ws.close(1000, 'client closing');
      } catch {
        // already closed
      }
    }
  }

  private connect(): void {
    this.state = 'connecting';
    const generation = ++this.generation;
    let ws: WsLike;
    try {
      ws = this.factory(this.o.url);
    } catch (error) {
      this.scheduleReconnect(`connect failed: ${error instanceof Error ? error.message : 'error'}`);
      return;
    }
    this.ws = ws;
    const step = this.o.stepTimeoutMs ?? 10_000;
    this.timers.push(this.o.clock.setTimeout(() => this.drop(generation, 'connect/auth/subscribe timeout'), step));
    ws.onopen = () => {
      if (generation !== this.generation) return;
      this.state = 'authenticating';
      this.lastMessageAt = this.o.clock.now();
      const expires = this.o.venueNow() + 10_000;
      this.send({ op: 'auth', args: [this.o.creds.apiKey, expires, signWsAuth(this.o.creds.apiSecret, expires)] });
    };
    ws.onmessage = (event) => {
      if (generation !== this.generation) return;
      this.lastMessageAt = this.o.clock.now();
      this.handle(generation, typeof event.data === 'string' ? event.data : String(event.data));
    };
    ws.onclose = () => {
      if (generation !== this.generation) return;
      this.drop(generation, 'closed by peer');
    };
    ws.onerror = () => undefined;
  }

  private send(message: unknown): void {
    try {
      this.ws?.send(JSON.stringify(message));
    } catch {
      // the close handler reconnects
    }
  }

  private handle(generation: number, text: string): void {
    let message: Record<string, unknown>;
    try {
      message = obj(JSON.parse(text), 'ws message');
    } catch {
      this.o.logger.warn('Private stream: unreadable message ignored');
      return;
    }
    if (message.op === 'auth') {
      if (message.success !== true) {
        this.o.logger.warn('Private stream: authentication refused by the venue');
        this.drop(generation, 'auth_failed', this.o.authFailureDelayMs ?? 300_000);
        return;
      }
      this.state = 'subscribing';
      this.send({ op: 'subscribe', args: [...PRIVATE_TOPICS] });
      return;
    }
    if (message.op === 'subscribe') {
      if (message.success !== true) {
        this.drop(generation, 'subscribe_failed');
        return;
      }
      this.clearTimers();
      this.state = 'resyncing';
      this.connectedAt = this.o.clock.now();
      const ping = this.o.pingIntervalMs ?? 20_000;
      const timeout = this.o.heartbeatTimeoutMs ?? 45_000;
      this.timers.push(
        this.o.clock.setInterval(() => {
          if (generation !== this.generation) return;
          if (this.o.clock.now() - this.lastMessageAt > timeout) {
            this.drop(generation, 'heartbeat timeout');
            return;
          }
          if (this.o.clock.now() - this.connectedAt > (this.o.stableAfterMs ?? 60_000)) this.attempt = 0;
          this.send({ op: 'ping' });
        }, ping),
      );
      this.o.onEvent({ kind: 'connected' });
      return;
    }
    if (message.op === 'pong' || message.op === 'ping') return;
    const topic = message.topic;
    if (typeof topic !== 'string') return;
    try {
      const data = list(message.data, `${topic}.data`);
      const at = typeof message.creationTime === 'number' ? message.creationTime : this.o.clock.now();
      const base = topic.split('.')[0];
      if (base === 'order') this.o.onEvent({ kind: 'order', orders: data.map((d) => parseOrder(d, null)) });
      else if (base === 'execution') this.o.onEvent({ kind: 'execution', executions: data.map((d) => parseExecution(d, null)) });
      else if (base === 'wallet') this.o.onEvent({ kind: 'wallet', balances: parseWallet(data), at });
      else if (base === 'position') this.o.onEvent({ kind: 'position', positions: data.map((d) => parsePosition(d, null)), at });
    } catch (error) {
      // A message we can not validate is not applied; the stream is no longer trusted until a resync.
      this.o.logger.warn('Private stream: malformed event; forcing a reconnect and REST resync', { topic, error });
      this.drop(generation, 'malformed event');
    }
  }

  private drop(generation: number, reason: string, minDelayMs = 0): void {
    if (generation !== this.generation || this.state === 'stopped') return;
    this.teardown();
    this.scheduleReconnect(reason, minDelayMs);
  }

  private scheduleReconnect(reason: string, minDelayMs = 0): void {
    if (this.state === 'stopped') return;
    this.state = 'backoff';
    const delay = Math.max(minDelayMs, backoffDelay(this.attempt, { baseMs: this.o.reconnect?.baseMs ?? 1_000, maxMs: this.o.reconnect?.maxMs ?? 60_000, jitter: 'equal' }, () => this.o.clock.random()));
    this.attempt += 1;
    this.reconnects += 1;
    this.o.onEvent({ kind: 'disconnected', reason, retryInMs: delay });
    this.reconnectTimer = this.o.clock.setTimeout(() => {
      this.reconnectTimer = null;
      if (this.state === 'backoff') this.connect();
    }, delay);
  }
}
