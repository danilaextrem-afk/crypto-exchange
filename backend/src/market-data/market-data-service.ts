import type { Clock } from '../common/clock.ts';
import type { Logger } from '../common/logger.ts';
import { Signal } from '../common/signal.ts';
import type { MarketConfig } from '../config/config.ts';
import { needsResync, OrderBook } from '../order-book/order-book.ts';
import type { Level } from '../order-book/order-book.ts';
import { BybitFeed } from './bybit-feed.ts';
import type { WebSocketFactory } from './bybit-feed.ts';
import type { OrderBookMessage } from './bybit-protocol.ts';
import { topicFor } from './bybit-protocol.ts';

/**
 *  connecting   - no socket open yet
 *  syncing      - socket open, waiting for the first snapshot
 *  live         - book synchronised and fresh
 *  stale        - book synchronised but no market data for longer than staleAfterMs
 *  disconnected - connection lost, reconnecting with backoff
 */
export type MarketStatus = 'connecting' | 'syncing' | 'live' | 'stale' | 'disconnected';

export interface MarketState {
  readonly status: MarketStatus;
  readonly symbol: string;
  readonly synced: boolean;
  readonly lastUpdateId: number | null;
  readonly lastDataAt: number | null;
  readonly ageMs: number | null;
  readonly exchangeTs: number | null;
  readonly reconnects: number;
  readonly resyncs: number;
  readonly counters: Readonly<{ snapshots: number; deltas: number; ignoredStale: number; ignoredUnsynced: number; invalid: number }>;
}

export interface BookSnapshot {
  readonly bids: readonly Level[];
  readonly asks: readonly Level[];
  readonly updateId: number;
  readonly exchangeTs: number;
  readonly receivedAt: number;
}

export interface TopOfBook {
  readonly bid: Level;
  readonly ask: Level;
  readonly updateId: number;
  readonly exchangeTs: number;
  readonly receivedAt: number;
}

/** What the rest of the system needs from the market data engine. */
export interface MarketDataSource {
  getState(): MarketState;
  getTopOfBook(): TopOfBook | null;
  getBookSnapshot(depth: number): BookSnapshot | null;
}

export interface MarketDataServiceOptions {
  readonly config: MarketConfig;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly wsFactory?: WebSocketFactory;
}

const UNSYNCED_DELTA_LIMIT = 20;

/**
 * Owns the Bybit connection and the local order book. Guarantees:
 *  - the book is only ever exposed after a snapshot and with an unbroken update sequence;
 *  - any gap, restart marker, crossed book or malformed message throws the book away and forces a
 *    reconnect (= fresh snapshot);
 *  - after a disconnect the old book is discarded, never served as if it were current.
 */
export class MarketDataService implements MarketDataSource {
  readonly onUpdate = new Signal<void>();
  readonly onStatus = new Signal<MarketStatus>();

  private readonly options: MarketDataServiceOptions;
  private readonly book: OrderBook;
  private readonly feed: BybitFeed;
  private watchdog: unknown = null;
  private lastStatus: MarketStatus = 'connecting';
  private lastDataAt: number | null = null;
  private exchangeTs: number | null = null;
  private resyncs = 0;
  private unsyncedStreak = 0;
  private readonly counters = { snapshots: 0, deltas: 0, ignoredStale: 0, ignoredUnsynced: 0, invalid: 0 };

  constructor(options: MarketDataServiceOptions) {
    this.options = options;
    const { config, clock, logger } = options;
    this.book = new OrderBook(config.maxBookLevelsPerSide);
    this.feed = new BybitFeed({
      url: config.wsUrl,
      topic: topicFor(config.depth, config.symbol),
      symbol: config.symbol,
      clock,
      logger: logger.child({ component: 'bybit-feed' }),
      heartbeatIntervalMs: config.heartbeatIntervalMs,
      heartbeatTimeoutMs: config.heartbeatTimeoutMs,
      subscribeTimeoutMs: config.subscribeTimeoutMs,
      connectTimeoutMs: config.connectTimeoutMs,
      reconnect: config.reconnect,
      stableConnectionMs: config.stableConnectionMs,
      ...(options.wsFactory ? { wsFactory: options.wsFactory } : {}),
      handlers: {
        onOpen: () => this.handleOpen(),
        onOrderBook: (message) => this.handleOrderBook(message),
        onDisconnected: (info) => this.handleDisconnected(info.reason),
        onInvalidMessage: (reason) => this.handleInvalid(reason),
      },
    });
  }

  start(): void {
    const interval = Math.min(1_000, Math.max(100, Math.floor(this.options.config.staleAfterMs / 4)));
    this.watchdog = this.options.clock.setInterval(() => this.refreshStatus(), interval);
    this.feed.start();
  }

  stop(): void {
    if (this.watchdog !== null) {
      this.options.clock.clearInterval(this.watchdog);
      this.watchdog = null;
    }
    this.feed.stop();
    this.book.clear();
    this.lastDataAt = null;
    this.refreshStatus();
  }

  getState(): MarketState {
    const now = this.options.clock.now();
    return {
      status: this.computeStatus(now),
      symbol: this.options.config.symbol,
      synced: this.book.synced,
      lastUpdateId: this.book.lastUpdateId,
      lastDataAt: this.lastDataAt,
      ageMs: this.lastDataAt === null ? null : Math.max(0, now - this.lastDataAt),
      exchangeTs: this.exchangeTs,
      reconnects: this.feed.getInfo().reconnects,
      resyncs: this.resyncs,
      counters: { ...this.counters },
    };
  }

  getTopOfBook(): TopOfBook | null {
    if (!this.book.synced || this.lastDataAt === null || this.exchangeTs === null) return null;
    const bid = this.book.bestBid();
    const ask = this.book.bestAsk();
    const updateId = this.book.lastUpdateId;
    if (bid === null || ask === null || updateId === null) return null;
    return { bid, ask, updateId, exchangeTs: this.exchangeTs, receivedAt: this.lastDataAt };
  }

  getBookSnapshot(depth: number): BookSnapshot | null {
    const updateId = this.book.lastUpdateId;
    if (!this.book.synced || this.lastDataAt === null || this.exchangeTs === null || updateId === null) return null;
    return { bids: this.book.bids(depth), asks: this.book.asks(depth), updateId, exchangeTs: this.exchangeTs, receivedAt: this.lastDataAt };
  }

  private computeStatus(now: number): MarketStatus {
    switch (this.feed.getInfo().state) {
      case 'stopped':
      case 'backoff':
        return 'disconnected';
      case 'idle':
      case 'connecting':
        return 'connecting';
      case 'subscribing':
      case 'streaming': {
        if (!this.book.synced || this.lastDataAt === null) return 'syncing';
        return now - this.lastDataAt > this.options.config.staleAfterMs ? 'stale' : 'live';
      }
    }
  }

  private refreshStatus(): void {
    const status = this.computeStatus(this.options.clock.now());
    if (status !== this.lastStatus) {
      this.lastStatus = status;
      this.options.logger.info('Market status changed', { status });
      this.onStatus.emit(status);
    }
  }

  private handleOpen(): void {
    this.book.clear();
    this.lastDataAt = null;
    this.exchangeTs = null;
    this.unsyncedStreak = 0;
    this.refreshStatus();
  }

  private handleDisconnected(reason: string): void {
    this.book.clear();
    this.lastDataAt = null;
    this.exchangeTs = null;
    this.unsyncedStreak = 0;
    this.options.logger.warn('Order book discarded after disconnect', { reason });
    this.refreshStatus();
  }

  private handleInvalid(reason: string): void {
    this.counters.invalid += 1;
    this.options.logger.warn('Invalid market data message', { reason });
    if (this.book.synced) this.forceResync('invalid_message');
  }

  private handleOrderBook(message: OrderBookMessage): void {
    const update = { updateId: message.updateId, bids: message.bids, asks: message.asks };
    let status;
    if (message.type === 'snapshot') {
      this.counters.snapshots += 1;
      status = this.book.applySnapshot(update);
    } else {
      this.counters.deltas += 1;
      status = this.book.applyDelta(update);
    }
    switch (status) {
      case 'applied':
        this.lastDataAt = this.options.clock.now();
        this.exchangeTs = message.exchangeTs;
        this.unsyncedStreak = 0;
        this.refreshStatus();
        this.onUpdate.emit();
        return;
      case 'ignored_stale':
        this.counters.ignoredStale += 1;
        return;
      case 'ignored_unsynced':
        this.counters.ignoredUnsynced += 1;
        this.unsyncedStreak += 1;
        if (this.unsyncedStreak >= UNSYNCED_DELTA_LIMIT) this.forceResync('no_snapshot');
        return;
      default:
        if (needsResync(status)) this.forceResync(status);
    }
  }

  private forceResync(reason: string): void {
    this.resyncs += 1;
    this.lastDataAt = null;
    this.exchangeTs = null;
    this.book.clear();
    this.options.logger.warn('Order book resync required', { reason });
    this.refreshStatus();
    this.feed.resync(reason);
  }
}
