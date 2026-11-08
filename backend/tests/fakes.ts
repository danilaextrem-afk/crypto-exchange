import type { WebSocketFactory, WebSocketLike } from '../src/market-data/bybit-feed.ts';
import type { MarketConfig } from '../src/config/config.ts';
import { topicFor } from '../src/market-data/bybit-protocol.ts';

export const TOPIC = topicFor(50, 'BTCUSDT');

export class FakeWebSocket implements WebSocketLike {
  readyState = 0;
  readonly url: string;
  readonly sent: string[] = [];
  readonly closeCalls: Array<number | undefined> = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  constructor(url: string) {
    this.url = url;
  }

  send(data: string): void {
    if (this.readyState !== 1) throw new Error('socket is not open');
    this.sent.push(data);
  }

  close(code?: number): void {
    this.closeCalls.push(code);
    this.readyState = 3;
  }

  // ---- helpers used by tests to play the role of the exchange / network
  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }
  receive(data: unknown): void {
    this.onmessage?.({ data: typeof data === 'string' || data instanceof ArrayBuffer ? data : JSON.stringify(data) });
  }
  serverClose(): void {
    this.readyState = 3;
    this.onclose?.({});
  }
  fail(): void {
    this.onerror?.({});
  }
  sentOps(): string[] {
    return this.sent.map((s) => String((JSON.parse(s) as { op?: unknown }).op));
  }
}

export class FakeSockets {
  readonly instances: FakeWebSocket[] = [];
  failNext = false;

  readonly factory: WebSocketFactory = (url) => {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('cannot create socket');
    }
    const socket = new FakeWebSocket(url);
    this.instances.push(socket);
    return socket;
  };

  get last(): FakeWebSocket {
    const socket = this.instances[this.instances.length - 1];
    if (socket === undefined) throw new Error('no socket created yet');
    return socket;
  }
}

export function testMarketConfig(overrides: Partial<MarketConfig> = {}): MarketConfig {
  return {
    wsUrl: 'wss://test.invalid/v5/public/spot',
    symbol: 'BTCUSDT',
    baseAsset: 'BTC',
    quoteAsset: 'USDT',
    depth: 50,
    staleAfterMs: 2000,
    heartbeatIntervalMs: 1000,
    heartbeatTimeoutMs: 3500,
    subscribeTimeoutMs: 2000,
    connectTimeoutMs: 2000,
    reconnect: { baseMs: 1000, maxMs: 8000, jitter: 'none' },
    stableConnectionMs: 10_000,
    maxBookLevelsPerSide: 100,
    ...overrides,
  };
}

type Pair = readonly [string, string];

export function bybitMessage(type: 'snapshot' | 'delta', updateId: number, bids: readonly Pair[], asks: readonly Pair[], ts = 1_700_000_000_000): string {
  return JSON.stringify({
    topic: TOPIC,
    type,
    ts,
    data: { s: 'BTCUSDT', b: bids, a: asks, u: updateId, seq: updateId * 10 },
    cts: ts - 2,
  });
}

export const snapshotMsg = (u: number, bids: readonly Pair[], asks: readonly Pair[], ts?: number): string => bybitMessage('snapshot', u, bids, asks, ts);
export const deltaMsg = (u: number, bids: readonly Pair[], asks: readonly Pair[], ts?: number): string => bybitMessage('delta', u, bids, asks, ts);

export const DEFAULT_BIDS: readonly Pair[] = [['60000.00', '1.5'], ['59999.50', '2'], ['59999.00', '3']];
export const DEFAULT_ASKS: readonly Pair[] = [['60000.50', '1'], ['60001.00', '2'], ['60001.50', '3']];
