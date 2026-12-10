import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { toBookView, toQuoteView, toStatusView } from '../api/presenters.ts';
import type { Clock } from '../common/clock.ts';
import type { Logger } from '../common/logger.ts';
import { clientIp } from '../common/net.ts';
import { RateLimiter } from '../common/rate-limiter.ts';
import type { Signal } from '../common/signal.ts';
import type { WsConfig } from '../config/config.ts';
import type { IndependentSpotBook, IndependentSpotEvent, WsChannel, WsServerMessage } from '../contracts/api-types.ts';
import type { SandboxSpot } from '../exchange/sandbox-spot.ts';
import type { MarketState, MarketStatus } from '../market-data/market-data-service.ts';
import type { BookView, QuoteFailure, QuoteService } from '../spread-engine/quote-service.ts';
import { WsConnection } from './ws-connection.ts';
import { acceptUpgrade, CloseCode, rejectUpgrade } from './ws-protocol.ts';

/** One streamable pair. Implemented by market-hub PairRuntime. */
export interface StreamPair {
  readonly symbol: string;
  readonly quotes: QuoteService;
  readonly market: { getState(): MarketState };
}

/** What the WebSocket API needs from the market data layer. */
export interface MarketStreams {
  readonly onUpdate: Signal<string>;
  readonly onStatus: Signal<{ symbol: string; status: MarketStatus }>;
  readonly pairs: readonly StreamPair[];
  get(symbol: string): StreamPair | undefined;
}

export interface WsApiServerOptions {
  readonly config: WsConfig;
  readonly trustProxy: boolean;
  /** TRUST_PROXY_HOPS: which X-Forwarded-For entry (counted from the right) is the client; 0 = leftmost. */
  readonly trustProxyHops?: number;
  readonly staleAfterMs: number;
  readonly markets: MarketStreams;
  readonly spotMarket?: Pick<SandboxSpot, 'findSettlement' | 'marketEvents'>;
  readonly clock: Clock;
  readonly logger: Logger;
}

interface Subscription {
  /** Last thing sent: 'data' or the unavailability reason. Avoids repeating the same notice. */
  lastState: string | null;
  depth: number;
}

interface Client {
  readonly conn: WsConnection;
  readonly ip: string;
  readonly quotes: Map<string, Subscription>;
  readonly books: Map<string, Subscription>;
  spotCursor: string | null;
  spotSymbol: string | null;
  violations: number;
}

const MAX_VIOLATIONS = 5;
const DEFAULT_BOOK_DEPTH = 10;
const MAX_SUBSCRIPTIONS = 20;
const SPOT_BATCH_SIZE = 100;

/**
 * Public, read-only WebSocket API. Streams VeltriX quotes and order books per pair (spread
 * applied, raw source prices included for transparency) and market status. Trading is NOT
 * possible over WebSocket.
 *
 * Updates are coalesced: at most one message per pair and channel per `broadcastIntervalMs`,
 * computed once and shared by every subscriber.
 */
export class WsApiServer {
  private readonly options: WsApiServerOptions;
  private readonly clients = new Map<string, Client>();
  private readonly perIp = new Map<string, number>();
  private readonly limiter: RateLimiter;
  private readonly dirty = new Set<string>();
  private broadcastTimer: unknown = null;
  private pingTimer: unknown = null;
  private unsubscribers: Array<() => void> = [];
  private seq = 0;
  private running = false;

  constructor(options: WsApiServerOptions) {
    this.options = options;
    const { messageRate, maxClients } = options.config;
    this.limiter = new RateLimiter({
      capacity: messageRate.capacity,
      refillPerSec: messageRate.refillPerSec,
      maxKeys: Math.max(maxClients * 2, 16),
      now: () => options.clock.now(),
    });
  }

  get clientCount(): number {
    return this.clients.size;
  }

  private get defaultSymbol(): string {
    return this.options.markets.pairs[0]?.symbol ?? '';
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const { clock, config, markets } = this.options;
    this.unsubscribers = [
      markets.onUpdate.subscribe((symbol) => {
        this.dirty.add(symbol);
      }),
      markets.onStatus.subscribe(({ symbol }) => {
        this.dirty.add(symbol);
        this.broadcastStatus(symbol);
      }),
    ];
    this.broadcastTimer = clock.setInterval(() => this.flush(), config.broadcastIntervalMs);
    this.pingTimer = clock.setInterval(() => {
      for (const client of this.clients.values()) client.conn.ping();
    }, config.pingIntervalMs);
  }

  stop(): void {
    this.running = false;
    const { clock } = this.options;
    if (this.broadcastTimer !== null) clock.clearInterval(this.broadcastTimer);
    if (this.pingTimer !== null) clock.clearInterval(this.pingTimer);
    this.broadcastTimer = null;
    this.pingTimer = null;
    for (const off of this.unsubscribers) off();
    this.unsubscribers = [];
    for (const client of [...this.clients.values()]) {
      client.conn.close(CloseCode.GOING_AWAY, 'server shutting down');
      client.conn.terminate();
    }
  }

  /** Attach to `http.Server`'s 'upgrade' event. */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const { config, trustProxy, logger, clock, markets } = this.options;
    if (!this.running) {
      rejectUpgrade(socket, 503, 'Service Unavailable');
      return;
    }
    let pathname: string;
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }
    if (pathname !== config.path) {
      rejectUpgrade(socket, 404, 'Not Found');
      return;
    }
    const origin = req.headers.origin;
    // Native mobile apps send no Origin. Browsers always do, so an allow-list protects against
    // cross-site WebSocket hijacking when the API is opened from a web page.
    if (origin !== undefined && config.allowedOrigins.length > 0 && !config.allowedOrigins.includes(origin)) {
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }
    if (this.clients.size >= config.maxClients) {
      rejectUpgrade(socket, 503, 'Service Unavailable');
      return;
    }
    const ip = clientIp(req, trustProxy, this.options.trustProxyHops ?? 0);
    if ((this.perIp.get(ip) ?? 0) >= config.maxConnectionsPerIp) {
      rejectUpgrade(socket, 429, 'Too Many Requests');
      return;
    }
    if (!acceptUpgrade(req, socket)) return;

    this.perIp.set(ip, (this.perIp.get(ip) ?? 0) + 1);
    let client: Client | null = null;
    const conn = new WsConnection(
      socket,
      {
        maxMessageBytes: config.maxPayloadBytes,
        maxBufferedBytes: config.maxBufferedBytes,
        clock,
        logger,
        onMessage: (text) => {
          if (client !== null) this.handleMessage(client, text);
        },
        onClose: () => {
          this.clients.delete(conn.id);
          const left = (this.perIp.get(ip) ?? 1) - 1;
          if (left <= 0) this.perIp.delete(ip);
          else this.perIp.set(ip, left);
        },
      },
      head,
    );
    client = { conn, ip, quotes: new Map(), books: new Map(), spotCursor: null, spotSymbol: null, violations: 0 };
    this.clients.set(conn.id, client);
    logger.debug('WebSocket client connected', { connectionId: conn.id });
    this.send(client, { type: 'hello', protocol: 2, symbols: markets.pairs.map((p) => p.symbol), defaultSymbol: this.defaultSymbol, serverTime: clock.now() });
    for (const pair of markets.pairs) this.send(client, { type: 'status', data: this.statusView(pair) });
  }

  private send(client: Client, message: WsServerMessage): void {
    client.conn.send(JSON.stringify(message));
  }

  private violation(client: Client, code: string, message: string): void {
    client.violations += 1;
    this.send(client, { type: 'error', code, message });
    if (client.violations > MAX_VIOLATIONS) client.conn.close(CloseCode.POLICY_VIOLATION, 'too many invalid messages');
  }

  private handleMessage(client: Client, text: string): void {
    if (!this.limiter.take(client.conn.id).allowed) {
      this.violation(client, 'RATE_LIMITED', 'Too many messages');
      return;
    }
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      this.violation(client, 'INVALID_JSON', 'Message is not valid JSON');
      return;
    }
    if (typeof message !== 'object' || message === null || Array.isArray(message)) {
      this.violation(client, 'INVALID_MESSAGE', 'Message must be a JSON object');
      return;
    }
    const { op, channel, depth, symbol: requestedSymbol } = message as Record<string, unknown>;
    if (op === 'ping') {
      this.send(client, { type: 'pong', serverTime: this.options.clock.now() });
      return;
    }
    if ((op === 'subscribe' || op === 'unsubscribe') && channel === 'spot_market') {
      this.updateSpotSubscription(client, op, requestedSymbol);
      return;
    }
    if ((op === 'subscribe' || op === 'unsubscribe') && (channel === 'quote' || channel === 'orderbook')) {
      const symbol = requestedSymbol === undefined ? this.defaultSymbol : requestedSymbol;
      const pair = typeof symbol === 'string' ? this.options.markets.get(symbol) : undefined;
      if (pair === undefined) {
        this.violation(client, 'UNKNOWN_SYMBOL', `symbol must be one of: ${this.options.markets.pairs.map((p) => p.symbol).join(', ')}`);
        return;
      }
      const target = channel === 'quote' ? client.quotes : client.books;
      if (op === 'unsubscribe') {
        target.delete(pair.symbol);
        this.send(client, { type: 'unsubscribed', channel: channel as WsChannel, symbol: pair.symbol });
        return;
      }
      if (!target.has(pair.symbol) && this.subscriptionCount(client) >= MAX_SUBSCRIPTIONS) {
        this.violation(client, 'TOO_MANY_SUBSCRIPTIONS', `At most ${MAX_SUBSCRIPTIONS} subscriptions per connection`);
        return;
      }
      if (channel === 'quote') {
        client.quotes.set(pair.symbol, { lastState: null, depth: 0 });
        this.send(client, { type: 'subscribed', channel: 'quote', symbol: pair.symbol });
        this.pushQuote(pair, [client]);
        return;
      }
      const max = this.options.config.maxDepth;
      const requested = depth === undefined ? Math.min(DEFAULT_BOOK_DEPTH, max) : depth;
      if (typeof requested !== 'number' || !Number.isInteger(requested) || requested < 1 || requested > max) {
        this.violation(client, 'INVALID_DEPTH', `depth must be an integer between 1 and ${max}`);
        return;
      }
      client.books.set(pair.symbol, { lastState: null, depth: requested });
      this.send(client, { type: 'subscribed', channel: 'orderbook', symbol: pair.symbol, depth: requested });
      this.pushBooks(pair, [client]);
      return;
    }
    this.violation(client, 'UNKNOWN_OPERATION', 'Supported: subscribe/unsubscribe (quote, orderbook, spot_market), ping');
  }

  private subscriptionCount(client: Client): number {
    return client.quotes.size + client.books.size + Number(client.spotCursor !== null);
  }

  private updateSpotSubscription(client: Client, op: 'subscribe' | 'unsubscribe', symbol: unknown): void {
    const spot = this.options.spotMarket;
    if (spot === undefined) {
      this.send(client, { type: 'error', code: 'FEATURE_DISABLED', message: 'Independent spot market data is closed' });
      return;
    }
    if (typeof symbol !== 'string' || !spot.findSettlement(symbol)) {
      this.violation(client, 'UNKNOWN_SYMBOL', 'Unknown independent spot market');
      return;
    }
    const market = symbol;
    if (op === 'unsubscribe') {
      if (client.spotSymbol === market) {
        client.spotCursor = null;
        client.spotSymbol = null;
      }
      this.sendSpot(client, JSON.stringify({ type: 'unsubscribed', channel: 'spot_market', symbol: market } satisfies WsServerMessage));
      return;
    }
    if (client.spotCursor === null && this.subscriptionCount(client) >= MAX_SUBSCRIPTIONS) {
      this.violation(client, 'TOO_MANY_SUBSCRIPTIONS', `At most ${MAX_SUBSCRIPTIONS} subscriptions per connection`);
      return;
    }
    try {
      const book = this.spotBook(spot, market);
      const depth = this.options.config.maxDepth;
      client.spotCursor = book.sequence;
      client.spotSymbol = market;
      if (this.sendSpot(client, JSON.stringify({ type: 'subscribed', channel: 'spot_market', symbol: market, depth } satisfies WsServerMessage))) {
        this.sendSpot(client, JSON.stringify({ type: 'spot_market_snapshot', data: book } satisfies WsServerMessage));
      }
    } catch (error) {
      this.options.logger.warn('Independent spot snapshot unavailable', { error });
      this.resetSpotSubscription(client);
    }
  }

  private resetSpotSubscription(client: Client): void {
    client.spotCursor = null;
    client.spotSymbol = null;
    this.sendSpot(client, JSON.stringify({ type: 'error', code: 'MARKET_DATA_UNAVAILABLE', message: 'Subscribe again for a fresh independent spot snapshot' } satisfies WsServerMessage));
  }

  /** Bound accumulating writes; permit one already depth-limited snapshot on an empty queue. */
  private sendSpot(client: Client, text: string): boolean {
    if (!client.conn.isOpen) return false;
    const payloadBytes = Buffer.byteLength(text, 'utf8');
    // Server-to-client frames are not masked.
    const frameBytes = payloadBytes + (payloadBytes < 126 ? 2 : payloadBytes < 65_536 ? 4 : 10);
    const buffered = client.conn.bufferedBytes;
    if (buffered > 0 && buffered + frameBytes > this.options.config.maxBufferedBytes) {
      this.options.logger.warn('Dropping slow independent Spot client', { buffered, frameBytes });
      // Closing immediately avoids queuing even a close frame behind the stalled writes.
      client.conn.terminate();
      return false;
    }
    return client.conn.send(text);
  }

  private spotBook(spot: NonNullable<WsApiServerOptions['spotMarket']>, symbol: string): IndependentSpotBook {
    const book = spot.findSettlement(symbol)!.snapshot();
    const depth = this.options.config.maxDepth;
    return { ...book, bids: book.bids.slice(0, depth), asks: book.asks.slice(0, depth) };
  }

  private flushSpot(clients: readonly Client[]): void {
    const spot = this.options.spotMarket;
    if (spot === undefined) return;
    const batches = new Map<string, IndependentSpotEvent[] | null>();
    const updatedBooks = new Map<string, string | null>();
    for (const client of clients) {
      const symbol = client.spotSymbol;
      if (symbol === null || client.spotCursor === null || !client.conn.isOpen) continue;
      const batchKey = symbol + ":" + client.spotCursor;
      let events = batches.get(batchKey);
      if (events === undefined) {
        try {
          events = spot.marketEvents(client.spotCursor, SPOT_BATCH_SIZE, symbol);
        } catch (error) {
          this.options.logger.warn('Independent spot event read failed', { error });
          events = null;
        }
        batches.set(batchKey, events);
      }
      if (events === null) {
        this.resetSpotSubscription(client);
        continue;
      }
      let bookChanged = false;
      for (const event of events) {
        const previousSequence = client.spotCursor;
        if (BigInt(event.sequence) !== BigInt(previousSequence) + 1n) {
          this.resetSpotSubscription(client);
          break;
        }
        if (!this.sendSpot(client, JSON.stringify({ type: 'spot_market_event', previousSequence, data: event } satisfies WsServerMessage))) break;
        client.spotCursor = event.sequence;
        if (event.kind === 'book') bookChanged = true;
      }
      if (bookChanged && client.spotCursor !== null && client.conn.isOpen) {
        let updatedBook = updatedBooks.get(symbol);
        if (updatedBook === undefined) {
          try {
            updatedBook = JSON.stringify({ type: 'spot_market_book', data: this.spotBook(spot, symbol) } satisfies WsServerMessage);
          } catch (error) {
            this.options.logger.warn('Independent spot order book unavailable', { error });
            updatedBook = null;
          }
          updatedBooks.set(symbol, updatedBook);
        }
        if (updatedBook === null) this.resetSpotSubscription(client);
        else this.sendSpot(client, updatedBook);
      }
    }
  }

  private statusView(pair: StreamPair) {
    return toStatusView(pair.market.getState(), this.options.staleAfterMs, this.options.clock.now());
  }

  private broadcastStatus(symbol: string): void {
    const pair = this.options.markets.get(symbol);
    if (pair === undefined) return;
    const text = JSON.stringify({ type: 'status', data: this.statusView(pair) } satisfies WsServerMessage);
    for (const client of this.clients.values()) client.conn.send(text);
  }

  private unavailable(channel: WsChannel, pair: StreamPair, failure: QuoteFailure): WsServerMessage {
    return {
      type: 'unavailable',
      channel,
      symbol: pair.symbol,
      reason: failure.reason,
      message: failure.message,
      market: pair.market.getState().status,
      serverTime: this.options.clock.now(),
    };
  }

  /** Periodic, coalesced broadcast. Also re-checks freshness so stale data is never streamed. */
  private flush(): void {
    const clients = [...this.clients.values()];
    this.flushSpot(clients);
    for (const pair of this.options.markets.pairs) {
      const quoteSubscribers = clients.filter((c) => c.quotes.has(pair.symbol));
      const bookSubscribers = clients.filter((c) => c.books.has(pair.symbol));
      if (quoteSubscribers.length === 0 && bookSubscribers.length === 0) {
        this.dirty.delete(pair.symbol);
        continue;
      }
      if (this.dirty.delete(pair.symbol)) {
        this.pushQuote(pair, quoteSubscribers);
        this.pushBooks(pair, bookSubscribers);
        continue;
      }
      // No new data: only tell clients if what they have has become unusable.
      const servingData =
        quoteSubscribers.some((c) => c.quotes.get(pair.symbol)?.lastState === 'data') || bookSubscribers.some((c) => c.books.get(pair.symbol)?.lastState === 'data');
      if (!servingData) continue;
      if (!pair.quotes.getQuote().ok) {
        this.pushQuote(pair, quoteSubscribers);
        this.pushBooks(pair, bookSubscribers);
      }
    }
  }

  private pushQuote(pair: StreamPair, targets: readonly Client[]): void {
    if (targets.length === 0) return;
    const result = pair.quotes.getQuote();
    if (result.ok) {
      this.seq += 1;
      const text = JSON.stringify({ type: 'quote', seq: this.seq, data: toQuoteView(result.quote, pair.symbol) } satisfies WsServerMessage);
      for (const client of targets) {
        const sub = client.quotes.get(pair.symbol);
        if (sub === undefined) continue;
        sub.lastState = 'data';
        client.conn.send(text);
      }
      return;
    }
    const text = JSON.stringify(this.unavailable('quote', pair, result));
    for (const client of targets) {
      const sub = client.quotes.get(pair.symbol);
      if (sub === undefined || sub.lastState === result.reason) continue;
      sub.lastState = result.reason;
      client.conn.send(text);
    }
  }

  private pushBooks(pair: StreamPair, targets: readonly Client[]): void {
    if (targets.length === 0) return;
    const cache = new Map<number, string>();
    const now = this.options.clock.now();
    for (const client of targets) {
      const sub = client.books.get(pair.symbol);
      if (sub === undefined) continue;
      let failure: QuoteFailure | null = null;
      let text = cache.get(sub.depth);
      if (text === undefined) {
        const view: BookView | QuoteFailure = pair.quotes.getBookView(sub.depth);
        if (view.ok) {
          this.seq += 1;
          text = JSON.stringify({ type: 'orderbook', seq: this.seq, data: toBookView(view, pair.symbol, sub.depth, now) } satisfies WsServerMessage);
          cache.set(sub.depth, text);
        } else {
          failure = view;
        }
      }
      if (text !== undefined) {
        sub.lastState = 'data';
        client.conn.send(text);
      } else if (failure !== null && sub.lastState !== failure.reason) {
        sub.lastState = failure.reason;
        this.send(client, this.unavailable('orderbook', pair, failure));
      }
    }
  }
}
