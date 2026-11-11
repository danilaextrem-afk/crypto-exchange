/**
 * Local imitation of the public «best bid / ask» endpoints of OKX, Kraken and Coinbase — in the
 * formats those venues really answer in, over a real HTTP socket. For development and tests only
 * (`npm run dev:fake`, the test suite): the prices are synthetic and say nothing about the market.
 * A test can move the price of a venue, make it slow, break it or take a pair off it.
 */
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export type FakeVenue = 'okx' | 'kraken' | 'coinbase';
/** ok — answers; error — HTTP 500; garbage — not JSON; crossed — ask below bid; hang — never answers. */
export type FakeVenueMode = 'ok' | 'error' | 'garbage' | 'crossed' | 'hang';

export interface FakeVenuesOptions {
  /** Mid prices by canonical symbol, e.g. { BTCUSDT: 60000 }. */
  readonly prices: Record<string, number>;
  /** How far each venue's price is from `prices`, in percent (venues never agree to the cent). */
  readonly offsetsPercent?: Partial<Record<FakeVenue, number>>;
}

const KRAKEN_BACK: Record<string, string> = { XBT: 'BTC', XDG: 'DOGE' };

export class FakeVenuesServer {
  readonly requests: Record<FakeVenue, number> = { okx: 0, kraken: 0, coinbase: 0 };
  private readonly prices: Map<string, number>;
  private readonly offsets: Record<FakeVenue, number>;
  private readonly modes: Record<FakeVenue, FakeVenueMode> = { okx: 'ok', kraken: 'ok', coinbase: 'ok' };
  private readonly delays: Record<FakeVenue, number> = { okx: 0, kraken: 0, coinbase: 0 };
  private readonly unlisted = new Set<string>();
  private readonly hanging = new Set<ServerResponse>();
  private server: Server | null = null;
  private port = 0;

  constructor(options: FakeVenuesOptions) {
    this.prices = new Map(Object.entries(options.prices));
    this.offsets = { okx: 0.01, kraken: -0.02, coinbase: 0.03, ...options.offsetsPercent };
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async start(): Promise<string> {
    this.server = createServer((req, res) => this.handle(req, res));
    await new Promise<void>((resolve) => this.server?.listen(0, '127.0.0.1', resolve));
    this.port = (this.server.address() as AddressInfo).port;
    return this.url;
  }

  async stop(): Promise<void> {
    for (const res of this.hanging) res.destroy();
    this.hanging.clear();
    const server = this.server;
    this.server = null;
    if (server === null) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** The market moves: every venue follows (each with its own offset). */
  setPrice(symbol: string, price: number): void {
    this.prices.set(symbol, price);
  }

  /** One venue shows a different price than the others, in percent of the market price. */
  setOffset(venue: FakeVenue, percent: number): void {
    this.offsets[venue] = percent;
  }

  setMode(venue: FakeVenue, mode: FakeVenueMode): void {
    this.modes[venue] = mode;
    if (mode !== 'hang') {
      for (const res of this.hanging) res.destroy();
      this.hanging.clear();
    }
  }

  setDelay(venue: FakeVenue, ms: number): void {
    this.delays[venue] = ms;
  }

  /** The venue stops listing the pair (or lists it again). */
  setListed(venue: FakeVenue, symbol: string, listed: boolean): void {
    if (listed) this.unlisted.delete(`${venue}:${symbol}`);
    else this.unlisted.add(`${venue}:${symbol}`);
  }

  private quote(venue: FakeVenue, symbol: string): { bid: string; ask: string } | null {
    const base = this.prices.get(symbol);
    if (base === undefined || this.unlisted.has(`${venue}:${symbol}`)) return null;
    const middle = base * (1 + this.offsets[venue] / 100);
    const half = middle * 0.00005; // a 0.01 % wide book
    const digits = middle >= 1000 ? 2 : middle >= 1 ? 4 : 6;
    const bid = (middle - half).toFixed(digits);
    const ask = (middle + half).toFixed(digits);
    return this.modes[venue] === 'crossed' ? { bid: ask, ask: bid } : { bid, ask };
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? '/', 'http://local');
    const venue: FakeVenue | null = url.pathname.startsWith('/api/v5/market/') ? 'okx' : url.pathname.startsWith('/0/public/') ? 'kraken' : url.pathname.startsWith('/products/') ? 'coinbase' : null;
    const send = (status: number, body: string) => {
      const write = () => res.writeHead(status, { 'content-type': 'application/json' }).end(body);
      if (venue !== null && this.delays[venue] > 0) setTimeout(write, this.delays[venue]);
      else write();
    };
    if (req.method !== 'GET' || venue === null) return send(404, '{"message":"NotFound"}');
    this.requests[venue] += 1;
    const mode = this.modes[venue];
    if (mode === 'hang') {
      this.hanging.add(res);
      res.on('close', () => this.hanging.delete(res));
      return;
    }
    if (mode === 'error') return send(500, '{"message":"internal error"}');
    if (mode === 'garbage') return send(200, '<html>maintenance</html>');

    if (venue === 'okx') {
      const instId = url.searchParams.get('instId') ?? '';
      const q = this.quote('okx', instId.replace('-', ''));
      if (q === null) return send(200, JSON.stringify({ code: '51001', msg: `Instrument ID, Instrument ID code, or Spread ID doesn't exist.`, data: [] }));
      return send(200, JSON.stringify({ code: '0', msg: '', data: [{ instType: 'SPOT', instId, last: q.ask, lastSz: '0.01', askPx: q.ask, askSz: '1.5', bidPx: q.bid, bidSz: '2.5', open24h: q.bid, high24h: q.ask, low24h: q.bid, volCcy24h: '1000', vol24h: '10', ts: String(Date.now()), sodUtc0: q.bid, sodUtc8: q.bid }] }));
    }
    if (venue === 'kraken') {
      const pair = url.searchParams.get('pair') ?? '';
      const canonical = pair.replace(/^(XBT|XDG)/, (m) => KRAKEN_BACK[m] ?? m);
      const q = this.quote('kraken', canonical);
      if (q === null) return send(200, JSON.stringify({ error: ['EQuery:Unknown asset pair'] }));
      return send(200, JSON.stringify({ error: [], result: { [pair]: { a: [q.ask, '1', '1.000'], b: [q.bid, '1', '1.000'], c: [q.ask, '0.00100000'], v: ['100.0', '200.0'], p: [q.bid, q.bid], t: [100, 200], l: [q.bid, q.bid], h: [q.ask, q.ask], o: q.bid } } }));
    }
    const product = decodeURIComponent(url.pathname.split('/')[2] ?? '');
    const q = this.quote('coinbase', product.replace('-', ''));
    if (q === null || !url.pathname.endsWith('/ticker')) return send(404, '{"message":"NotFound"}');
    return send(200, JSON.stringify({ ask: q.ask, bid: q.bid, volume: '1234.5', trade_id: 1, price: q.ask, size: '0.01', time: new Date().toISOString(), rfq_volume: '0' }));
  }
}
