import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { systemClock } from '../common/clock.ts';
import { silentLogger } from '../common/logger.ts';
import type { Logger } from '../common/logger.ts';
import { WsConnection } from '../websocket/ws-connection.ts';
import { acceptUpgrade } from '../websocket/ws-protocol.ts';

/**
 * Local imitation of the Bybit V5 public spot order book stream. FOR DEVELOPMENT AND TESTS ONLY.
 *
 * It speaks the same message format (subscribe ack, pong, snapshot, delta with `u`), so the real
 * market data engine can be exercised without internet access. Prices are SYNTHETIC and static
 * (only sizes change); a backend using it reports MARKET_DATA_MODE=simulated to the app.
 */
export interface FakeBookSpec {
  /** Best bid; the ask is one step above. */
  readonly price: number;
  readonly step: number;
}

export interface FakeBybitOptions {
  /** One book per symbol. Default: { BTCUSDT: { price: 60000, step: 0.5 } }. */
  readonly symbols?: Readonly<Record<string, FakeBookSpec>>;
  /** Shorthand for a single symbol (kept for the stage 13 tests). */
  readonly symbol?: string;
  readonly basePrice?: number;
  readonly depth?: number;
  readonly deltaIntervalMs?: number;
  readonly host?: string;
  readonly port?: number;
  readonly logger?: Logger;
}

interface Book {
  readonly symbol: string;
  readonly topic: string;
  readonly bids: Array<[string, string]>;
  readonly asks: Array<[string, string]>;
  readonly decimals: number;
}

interface Peer {
  readonly conn: WsConnection;
  readonly topics: Set<string>;
}

const SIZES = ['0.5', '0.75', '1', '1.25'];

export class FakeBybitServer {
  private readonly depth: number;
  private readonly options: FakeBybitOptions;
  private readonly logger: Logger;
  private readonly peers = new Set<Peer>();
  private readonly books = new Map<string, Book>();
  private server: Server | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private updateId = 1000;
  private tick = 0;
  private paused = false;
  private gapPending = false;
  private silent = false;
  private klineFailing = false;
  private readonly specs = new Map<string, FakeBookSpec & { decimals: number }>();
  totalConnections = 0;
  /** Number of REST kline requests answered (for cache tests). */
  klineRequests = 0;

  constructor(options: FakeBybitOptions = {}) {
    this.options = options;
    this.depth = options.depth ?? 50;
    this.logger = options.logger ?? silentLogger;
    const specs = options.symbols ?? { [options.symbol ?? 'BTCUSDT']: { price: options.basePrice ?? 60_000, step: 0.5 } };
    for (const [symbol, spec] of Object.entries(specs)) {
      const decimals = spec.step >= 0.01 ? 2 : Math.min(8, Math.ceil(-Math.log10(spec.step)));
      const topic = `orderbook.${this.depth}.${symbol}`;
      const book: Book = { symbol, topic, bids: [], asks: [], decimals };
      for (let i = 0; i < this.depth; i++) {
        book.bids.push([(spec.price - i * spec.step).toFixed(decimals), '1']);
        book.asks.push([(spec.price + spec.step + i * spec.step).toFixed(decimals), '1']);
      }
      this.books.set(topic, book);
      this.specs.set(symbol, { ...spec, decimals });
    }
  }

  get openConnections(): number {
    return this.peers.size;
  }

  async start(): Promise<string> {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://fake');
      if (req.method === 'GET' && url.pathname === '/v5/market/kline') {
        this.klineRequests += 1;
        if (this.klineFailing) {
          res.writeHead(502).end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end(this.kline(url.searchParams));
        return;
      }
      if (req.method === 'GET' && (url.pathname === '/v5/market/tickers' || url.pathname === '/v5/market/recent-trade')) {
        this.klineRequests += 1;
        if (this.klineFailing) {
          res.writeHead(502).end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end(url.pathname === '/v5/market/tickers' ? this.ticker(url.searchParams) : this.recentTrades(url.searchParams));
        return;
      }
      res.writeHead(404).end();
    });
    server.on('upgrade', (req, socket, head) => {
      if (!acceptUpgrade(req, socket)) return;
      this.totalConnections += 1;
      let peer: Peer | null = null;
      const conn = new WsConnection(
        socket,
        {
          maxMessageBytes: 65_536,
          maxBufferedBytes: 8 * 1024 * 1024,
          clock: systemClock,
          logger: this.logger,
          onMessage: (text) => {
            if (peer !== null) this.handle(peer, text);
          },
          onClose: () => {
            if (peer !== null) this.peers.delete(peer);
          },
        },
        head,
      );
      peer = { conn, topics: new Set() };
      this.peers.add(peer);
    });
    this.server = server;
    await new Promise<void>((resolve) => server.listen(this.options.port ?? 0, this.options.host ?? '127.0.0.1', resolve));
    this.timer = setInterval(() => this.sendDelta(), this.options.deltaIntervalMs ?? 100);
    const address = server.address() as AddressInfo;
    return `ws://${this.options.host ?? '127.0.0.1'}:${address.port}/v5/public/spot`;
  }

  async stop(): Promise<void> {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    for (const peer of this.peers) peer.conn.terminate();
    this.peers.clear();
    const server = this.server;
    this.server = null;
    if (server !== null) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
  }

  /** Stops sending deltas (the connection and pongs stay alive): the engine must detect staleness. */
  pauseDeltas(): void {
    this.paused = true;
  }

  resumeDeltas(): void {
    this.paused = false;
  }

  /**
   * Moves the market: the book is rebuilt around the new price and sent as a fresh snapshot (Bybit does
   * the same after a big change; the client must replace its local book). Tickers follow.
   */
  movePrice(symbol: string, price: number): void {
    const spec = this.specs.get(symbol);
    const book = this.books.get(`orderbook.${this.depth}.${symbol}`);
    if (spec === undefined || book === undefined) throw new Error(`fake Bybit has no ${symbol}`);
    this.specs.set(symbol, { ...spec, price });
    book.bids.length = 0;
    book.asks.length = 0;
    for (let i = 0; i < this.depth; i++) {
      book.bids.push([(price - i * spec.step).toFixed(spec.decimals), '1']);
      book.asks.push([(price + spec.step + i * spec.step).toFixed(spec.decimals), '1']);
    }
    // The update number is shared by all pairs and is NOT advanced here: the other pairs must not see a gap.
    const text = this.message(book, 'snapshot', book.bids, book.asks);
    for (const peer of this.peers) if (peer.topics.has(book.topic)) peer.conn.send(text);
  }

  /** Stops answering anything, pings included: the engine must detect a dead connection. */
  setSilent(silent: boolean): void {
    this.silent = silent;
  }

  /** REST kline requests answer 502 while set: the backend must fall back to its last copy. */
  setKlineFailing(failing: boolean): void {
    this.klineFailing = failing;
  }

  /** The base URL of the REST imitation (same port as the WebSocket). */
  get restUrl(): string {
    const address = this.server?.address() as AddressInfo | null | undefined;
    if (address === null || address === undefined) throw new Error('FakeBybitServer is not started');
    return `http://${this.options.host ?? '127.0.0.1'}:${address.port}`;
  }

  /**
   * SYNTHETIC candles: a deterministic wave around the configured price (the same request always
   * gives the same numbers), ending at the current best bid. Not market data.
   */
  private kline(params: URLSearchParams): string {
    const symbol = params.get('symbol') ?? '';
    const spec = this.specs.get(symbol);
    if (params.get('category') !== 'spot' || spec === undefined) return JSON.stringify({ retCode: 10001, retMsg: 'params error: symbol invalid', result: {} });
    const minutes: Record<string, number> = { '1': 1, '5': 5, '15': 15, '60': 60, '240': 240, D: 1440, W: 10080 };
    const step = (minutes[params.get('interval') ?? ''] ?? 0) * 60_000;
    if (step === 0) return JSON.stringify({ retCode: 10001, retMsg: 'params error: interval invalid', result: {} });
    const limit = Math.min(1000, Math.max(1, Number(params.get('limit') ?? '200') || 200));
    const lastOpen = Math.floor(Date.now() / step) * step;
    const fmt = (n: number) => n.toFixed(spec.decimals);
    const amplitude = spec.price * 0.02;
    const wave = (i: number) => spec.price + amplitude * (Math.sin(i / 7) * 0.7 + Math.sin(i / 2.3) * 0.3);
    const list: string[][] = [];
    for (let k = 0; k < limit; k++) {
      const i = limit - 1 - k; // list is newest first, like Bybit
      const open = wave(i);
      const close = k === 0 ? spec.price : wave(i + 1);
      const high = Math.max(open, close) + amplitude * 0.15 * (1 + Math.sin(i * 1.7));
      const low = Math.min(open, close) - amplitude * 0.15 * (1 + Math.cos(i * 1.3));
      list.push([String(lastOpen - k * step), fmt(open), fmt(high), fmt(low), fmt(close), (10 + (i % 9) * 3.5).toFixed(4), '0']);
    }
    return JSON.stringify({ retCode: 0, retMsg: 'OK', result: { symbol, category: 'spot', list }, time: Date.now() });
  }

  /** SYNTHETIC 24h statistics consistent with the synthetic candles (±2 % around the price). */
  private ticker(params: URLSearchParams): string {
    const symbol = params.get('symbol') ?? '';
    const spec = this.specs.get(symbol);
    if (params.get('category') !== 'spot' || spec === undefined) return JSON.stringify({ retCode: 10001, retMsg: 'params error: symbol invalid', result: {} });
    const fmt = (n: number) => n.toFixed(spec.decimals);
    const item = {
      symbol,
      lastPrice: fmt(spec.price),
      highPrice24h: fmt(spec.price * 1.021),
      lowPrice24h: fmt(spec.price * 0.979),
      prevPrice24h: fmt(spec.price / 1.0161),
      volume24h: '1234.5678',
      turnover24h: (1234.5678 * spec.price).toFixed(4),
      price24hPcnt: '0.0161',
    };
    return JSON.stringify({ retCode: 0, retMsg: 'OK', result: { category: 'spot', list: [item] }, time: Date.now() });
  }

  /** SYNTHETIC public trades around the current price, newest first, a new one every second. */
  private recentTrades(params: URLSearchParams): string {
    const symbol = params.get('symbol') ?? '';
    const spec = this.specs.get(symbol);
    if (params.get('category') !== 'spot' || spec === undefined) return JSON.stringify({ retCode: 10001, retMsg: 'params error: symbol invalid', result: {} });
    const limit = Math.min(60, Math.max(1, Number(params.get('limit') ?? '60') || 60));
    const nowSec = Math.floor(Date.now() / 1000);
    const list = Array.from({ length: limit }, (_, k) => {
      const t = nowSec - k;
      const buy = (t * 7) % 3 !== 0;
      return {
        execId: `fake-${symbol}-${t}`,
        symbol,
        price: (buy ? spec.price + spec.step : spec.price).toFixed(spec.decimals),
        size: (0.001 + ((t * 13) % 50) / 1000).toFixed(4),
        side: buy ? 'Buy' : 'Sell',
        time: String(t * 1000),
        isBlockTrade: false,
      };
    });
    return JSON.stringify({ retCode: 0, retMsg: 'OK', result: { category: 'spot', list }, time: Date.now() });
  }

  /** The next delta skips one update id: the engine must detect the gap and resync. */
  injectGap(): void {
    this.gapPending = true;
  }

  /** Abruptly drops every connection: the engine must reconnect and rebuild the book. */
  dropAll(): void {
    for (const peer of this.peers) peer.conn.terminate();
    this.peers.clear();
  }

  private handle(peer: Peer, text: string): void {
    if (this.silent) return;
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof message !== 'object' || message === null) return;
    const { op, args } = message as { op?: unknown; args?: unknown };
    if (op === 'ping') {
      peer.conn.send(JSON.stringify({ success: true, ret_msg: 'pong', conn_id: 'fake', op: 'ping' }));
      return;
    }
    if (op === 'subscribe') {
      const topic = Array.isArray(args) && args.length === 1 && typeof args[0] === 'string' ? args[0] : '';
      const book = this.books.get(topic);
      peer.conn.send(JSON.stringify({ success: book !== undefined, ret_msg: book !== undefined ? 'subscribe' : 'error:handler not found', conn_id: 'fake', op: 'subscribe' }));
      if (book === undefined) return;
      peer.topics.add(topic);
      peer.conn.send(this.message(book, 'snapshot', book.bids, book.asks));
    }
  }

  private message(book: Book, type: 'snapshot' | 'delta', bids: ReadonlyArray<readonly [string, string]>, asks: ReadonlyArray<readonly [string, string]>): string {
    const ts = Date.now();
    return JSON.stringify({ topic: book.topic, type, ts, data: { s: book.symbol, b: bids, a: asks, u: this.updateId, seq: this.updateId * 10 }, cts: ts - 1 });
  }

  private sendDelta(): void {
    if (this.paused || this.silent) return;
    this.tick += 1;
    this.updateId += this.gapPending ? 2 : 1;
    this.gapPending = false;
    const size = SIZES[this.tick % SIZES.length] ?? '1';
    for (const book of this.books.values()) {
      const bid = book.bids[0];
      const ask = book.asks[0];
      if (bid === undefined || ask === undefined) continue;
      bid[1] = size;
      ask[1] = size;
      const text = this.message(book, 'delta', [[bid[0], size]], [[ask[0], size]]);
      for (const peer of this.peers) if (peer.topics.has(book.topic)) peer.conn.send(text);
    }
  }
}
