import type { Decimal } from '../common/decimal.ts';

export interface Level {
  readonly price: Decimal;
  readonly size: Decimal;
}

export interface BookUpdate {
  readonly updateId: number;
  readonly bids: readonly Level[];
  readonly asks: readonly Level[];
}

/**
 * Result of applying an update.
 *  - applied:           the book changed and is consistent.
 *  - ignored_stale:     delta older than (or equal to) what we already have; safely skipped.
 *  - ignored_unsynced:  delta received while there is no snapshot yet; skipped.
 *  - gap | restart | crossed | overflow: the book can no longer be trusted. It has been cleared and
 *    the caller MUST resynchronise (see needsResync).
 */
export type BookApplyStatus =
  | 'applied'
  | 'ignored_stale'
  | 'ignored_unsynced'
  | 'gap'
  | 'restart'
  | 'crossed'
  | 'overflow';

export function needsResync(status: BookApplyStatus): boolean {
  return status === 'gap' || status === 'restart' || status === 'crossed' || status === 'overflow';
}

function sortDesc(a: Level, b: Level): number {
  return b.price.cmp(a.price);
}

function sortAsc(a: Level, b: Level): number {
  return a.price.cmp(b.price);
}

/**
 * Local level-2 order book maintained from an exchange snapshot + delta stream.
 * Sequence rule (Bybit `u`): after a snapshot with update id N the next delta must be N+1.
 */
export class OrderBook {
  private readonly bidMap = new Map<string, Level>();
  private readonly askMap = new Map<string, Level>();
  private sortedBids: Level[] | null = null;
  private sortedAsks: Level[] | null = null;
  private updateId: number | null = null;
  private isSynced = false;
  private readonly maxLevelsPerSide: number;

  constructor(maxLevelsPerSide: number) {
    this.maxLevelsPerSide = maxLevelsPerSide;
  }

  get synced(): boolean {
    return this.isSynced;
  }

  get lastUpdateId(): number | null {
    return this.updateId;
  }

  clear(): void {
    this.bidMap.clear();
    this.askMap.clear();
    this.sortedBids = null;
    this.sortedAsks = null;
    this.updateId = null;
    this.isSynced = false;
  }

  /** Replaces the whole book. Zero-size levels in a snapshot are ignored. */
  applySnapshot(update: BookUpdate): BookApplyStatus {
    if (update.bids.length > this.maxLevelsPerSide || update.asks.length > this.maxLevelsPerSide) {
      this.clear();
      return 'overflow';
    }
    const bids = new Map<string, Level>();
    const asks = new Map<string, Level>();
    for (const level of update.bids) if (level.size.isPositive()) bids.set(level.price.toString(), level);
    for (const level of update.asks) if (level.size.isPositive()) asks.set(level.price.toString(), level);

    this.bidMap.clear();
    this.askMap.clear();
    for (const [key, level] of bids) this.bidMap.set(key, level);
    for (const [key, level] of asks) this.askMap.set(key, level);
    this.sortedBids = null;
    this.sortedAsks = null;
    this.updateId = update.updateId;
    this.isSynced = true;

    if (this.isCrossed()) {
      this.clear();
      return 'crossed';
    }
    return 'applied';
  }

  applyDelta(update: BookUpdate): BookApplyStatus {
    if (!this.isSynced || this.updateId === null) return 'ignored_unsynced';
    if (update.updateId === 1) {
      // Bybit uses u = 1 to signal a service restart: a fresh snapshot is required.
      this.clear();
      return 'restart';
    }
    if (update.updateId <= this.updateId) return 'ignored_stale';
    if (update.updateId !== this.updateId + 1) {
      this.clear();
      return 'gap';
    }

    for (const level of update.bids) this.applyLevel(this.bidMap, level);
    for (const level of update.asks) this.applyLevel(this.askMap, level);
    this.sortedBids = null;
    this.sortedAsks = null;
    this.updateId = update.updateId;

    if (this.bidMap.size > this.maxLevelsPerSide || this.askMap.size > this.maxLevelsPerSide) {
      this.clear();
      return 'overflow';
    }
    if (this.isCrossed()) {
      this.clear();
      return 'crossed';
    }
    return 'applied';
  }

  private applyLevel(map: Map<string, Level>, level: Level): void {
    const key = level.price.toString();
    if (level.size.isZero()) map.delete(key);
    else map.set(key, level);
  }

  /** Best (highest) bids first. */
  bids(depth?: number): readonly Level[] {
    this.sortedBids ??= [...this.bidMap.values()].sort(sortDesc);
    return depth === undefined ? this.sortedBids : this.sortedBids.slice(0, depth);
  }

  /** Best (lowest) asks first. */
  asks(depth?: number): readonly Level[] {
    this.sortedAsks ??= [...this.askMap.values()].sort(sortAsc);
    return depth === undefined ? this.sortedAsks : this.sortedAsks.slice(0, depth);
  }

  bestBid(): Level | null {
    return this.bids()[0] ?? null;
  }

  bestAsk(): Level | null {
    return this.asks()[0] ?? null;
  }

  levelCounts(): { bids: number; asks: number } {
    return { bids: this.bidMap.size, asks: this.askMap.size };
  }

  private isCrossed(): boolean {
    const bid = this.bestBid();
    const ask = this.bestAsk();
    return bid !== null && ask !== null && bid.price.gte(ask.price);
  }
}
