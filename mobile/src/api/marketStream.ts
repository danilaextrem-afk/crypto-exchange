/**
 * Live VeltriX quotes and order books over ONE WebSocket for the whole app, with automatic
 * reconnection (exponential backoff + jitter) and re-subscription.
 *
 * Safety rule for screens: trade only while a quote's status is 'live'. When the server reports
 * that data is unusable, or the stream goes silent for `quoteTimeoutMs`, the quote becomes
 * 'unavailable' and the last price may be shown greyed out, never used for a trade.
 *
 * The socket is opened when the first screen subscribes and closed shortly after the last one
 * leaves. No React Native imports: tested in Node against the real backend.
 */
import type { MarketStatus, OrderBookView, VeltrixQuote, WsServerMessage } from './contracts';

export type FeedStatus = 'connecting' | 'live' | 'unavailable' | 'reconnecting';

export interface QuoteState {
  readonly status: FeedStatus;
  /** Last quote. Only for reference unless status === 'live'. */
  readonly quote: VeltrixQuote | null;
  /** Why the quote is unavailable: server reason, CLIENT_TIMEOUT or DISCONNECTED. */
  readonly reason: string | null;
  readonly market: MarketStatus | null;
  /** Device time of the last quote. */
  readonly receivedAt: number | null;
}

export interface BookState {
  readonly status: FeedStatus;
  readonly book: OrderBookView | null;
  readonly reason: string | null;
  readonly receivedAt: number | null;
}

export interface SocketLike {
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string): void;
  close(): void;
}

export interface MarketStreamOptions {
  /** e.g. wss://api.example.com/ws */
  readonly url: string;
  readonly socketFactory?: (url: string) => SocketLike;
  readonly reconnectBaseMs?: number;
  readonly reconnectMaxMs?: number;
  /** No quote for longer than this = stale. */
  readonly quoteTimeoutMs?: number;
  /** Keep the socket this long after the last subscriber left. */
  readonly idleCloseMs?: number;
  readonly random?: () => number;
}

export const INITIAL_QUOTE: QuoteState = { status: 'connecting', quote: null, reason: null, market: null, receivedAt: null };
export const INITIAL_BOOK: BookState = { status: 'connecting', book: null, reason: null, receivedAt: null };

interface Channel<S> {
  state: S;
  readonly listeners: Set<(state: S) => void>;
}

const defaultFactory = (url: string): SocketLike => new WebSocket(url) as unknown as SocketLike;

export class MarketStream {
  private readonly options: MarketStreamOptions;
  private readonly quotes = new Map<string, Channel<QuoteState>>();
  private readonly books = new Map<string, Channel<BookState> & { depth: number }>();
  private socket: SocketLike | null = null;
  private open = false;
  private attempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdog: ReturnType<typeof setInterval> | null = null;

  constructor(options: MarketStreamOptions) {
    this.options = options;
  }

  /** Subscribes to live quotes of `symbol`. The listener gets the current state immediately. */
  watchQuote(symbol: string, listener: (state: QuoteState) => void): () => void {
    let channel = this.quotes.get(symbol);
    if (channel === undefined) {
      channel = { state: INITIAL_QUOTE, listeners: new Set() };
      this.quotes.set(symbol, channel);
      this.sendIfOpen({ op: 'subscribe', channel: 'quote', symbol });
    }
    channel.listeners.add(listener);
    listener(channel.state);
    this.ensureRunning();
    return () => {
      const current = this.quotes.get(symbol);
      if (current === undefined) return;
      current.listeners.delete(listener);
      if (current.listeners.size === 0) {
        this.quotes.delete(symbol);
        this.sendIfOpen({ op: 'unsubscribe', channel: 'quote', symbol });
        this.maybeIdle();
      }
    };
  }

  watchBook(symbol: string, depth: number, listener: (state: BookState) => void): () => void {
    const key = `${symbol}:${depth}`;
    let channel = this.books.get(key);
    if (channel === undefined) {
      channel = { state: INITIAL_BOOK, listeners: new Set(), depth };
      this.books.set(key, channel);
      this.sendIfOpen({ op: 'subscribe', channel: 'orderbook', symbol, depth });
    }
    channel.listeners.add(listener);
    listener(channel.state);
    this.ensureRunning();
    return () => {
      const current = this.books.get(key);
      if (current === undefined) return;
      current.listeners.delete(listener);
      if (current.listeners.size === 0) {
        this.books.delete(key);
        if (![...this.books.keys()].some((k) => k.startsWith(`${symbol}:`))) this.sendIfOpen({ op: 'unsubscribe', channel: 'orderbook', symbol });
        this.maybeIdle();
      }
    };
  }

  /** Closes everything (sign-out, app shutdown). */
  close(): void {
    for (const timer of [this.reconnectTimer, this.idleTimer]) if (timer !== null) clearTimeout(timer);
    if (this.watchdog !== null) clearInterval(this.watchdog);
    this.reconnectTimer = null;
    this.idleTimer = null;
    this.watchdog = null;
    this.detach()?.close();
  }

  private get subscribers(): number {
    return this.quotes.size + this.books.size;
  }

  private ensureRunning(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.socket === null && this.reconnectTimer === null) this.connect();
    if (this.watchdog === null) {
      const timeout = this.options.quoteTimeoutMs ?? 10_000;
      this.watchdog = setInterval(() => {
        const now = Date.now();
        let silent = false;
        for (const channel of this.quotes.values()) {
          if (channel.state.status === 'live' && channel.state.receivedAt !== null && now - channel.state.receivedAt > timeout) {
            this.emit(channel, { ...channel.state, status: 'unavailable', reason: 'CLIENT_TIMEOUT' });
            silent = true;
          }
        }
        if (silent) {
          this.detach()?.close(); // the stream went quiet: reconnect
          this.scheduleReconnect();
        }
      }, Math.max(250, Math.floor(timeout / 4)));
    }
  }

  private maybeIdle(): void {
    if (this.subscribers > 0 || this.idleTimer !== null) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.subscribers === 0) this.close();
    }, this.options.idleCloseMs ?? 15_000);
  }

  private sendIfOpen(message: Record<string, unknown>): void {
    if (this.open && this.socket !== null) this.socket.send(JSON.stringify(message));
  }

  private emit<S>(channel: Channel<S>, state: S): void {
    channel.state = state;
    for (const listener of [...channel.listeners]) listener(state);
  }

  private detach(): SocketLike | null {
    const socket = this.socket;
    this.socket = null;
    this.open = false;
    if (socket !== null) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
    }
    return socket;
  }

  private connect(): void {
    if (this.subscribers === 0) return;
    let socket: SocketLike;
    try {
      socket = (this.options.socketFactory ?? defaultFactory)(this.options.url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    socket.onopen = () => {
      this.attempt = 0;
      this.open = true;
      for (const symbol of this.quotes.keys()) socket.send(JSON.stringify({ op: 'subscribe', channel: 'quote', symbol }));
      for (const [key, channel] of this.books) {
        socket.send(JSON.stringify({ op: 'subscribe', channel: 'orderbook', symbol: key.split(':')[0], depth: channel.depth }));
      }
    };
    socket.onmessage = (event) => this.handle(event.data);
    socket.onclose = () => {
      if (this.socket === socket) this.scheduleReconnect();
    };
    socket.onerror = () => {
      if (this.socket === socket) {
        this.detach()?.close();
        this.scheduleReconnect();
      }
    };
  }

  private scheduleReconnect(): void {
    this.detach();
    if (this.reconnectTimer !== null || this.subscribers === 0) return;
    const base = this.options.reconnectBaseMs ?? 1_000;
    const cap = Math.min(this.options.reconnectMaxMs ?? 30_000, base * 2 ** Math.min(this.attempt, 10));
    const delay = Math.floor(cap / 2 + (this.options.random ?? Math.random)() * (cap / 2));
    this.attempt += 1;
    for (const channel of this.quotes.values()) this.emit(channel, { ...channel.state, status: 'reconnecting', reason: 'DISCONNECTED' });
    for (const channel of this.books.values()) this.emit(channel, { ...channel.state, status: 'reconnecting', reason: 'DISCONNECTED' });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private handle(data: unknown): void {
    if (typeof data !== 'string') return;
    let message: WsServerMessage;
    try {
      message = JSON.parse(data) as WsServerMessage;
    } catch {
      return;
    }
    if (message.type === 'quote') {
      const channel = this.quotes.get(message.data.symbol);
      if (channel !== undefined) this.emit(channel, { status: 'live', quote: message.data, reason: null, market: 'live', receivedAt: Date.now() });
      return;
    }
    if (message.type === 'orderbook') {
      for (const [key, channel] of this.books) {
        if (key === `${message.data.symbol}:${message.data.depth}`) this.emit(channel, { status: 'live', book: message.data, reason: null, receivedAt: Date.now() });
      }
      return;
    }
    if (message.type === 'unavailable') {
      if (message.channel === 'quote') {
        const channel = this.quotes.get(message.symbol);
        if (channel !== undefined) this.emit(channel, { ...channel.state, status: 'unavailable', reason: message.reason, market: message.market });
      } else {
        for (const [key, channel] of this.books) {
          if (key.startsWith(`${message.symbol}:`)) this.emit(channel, { ...channel.state, status: 'unavailable', reason: message.reason });
        }
      }
      return;
    }
    if (message.type === 'status') {
      const channel = this.quotes.get(message.data.symbol);
      if (channel !== undefined) this.emit(channel, { ...channel.state, market: message.data.status });
    }
  }
}
