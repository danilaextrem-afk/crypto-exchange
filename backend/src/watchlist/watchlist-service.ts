import type { Clock } from '../common/clock.ts';
import { AppError, ErrorCodes } from '../common/errors.ts';
import type { Database } from '../db/database.ts';

/** CoinGecko ids: lowercase letters, digits, "-", "." and "_" ("bitcoin", "usd-coin", "avalanche-2"). */
export const COIN_ID_RE = /^[a-z0-9][a-z0-9._-]{0,99}$/;
export const WATCHLIST_MAX = 200;

export interface WatchlistView {
  /** CoinGecko ids in the order they were added. */
  readonly coinIds: string[];
  readonly max: number;
}

/**
 * The user's favourite coins («Избранное»), shared by every screen and device: Dashboard, Markets,
 * comparison and the AI assistant context. Changes are per coin (add / remove), so two devices
 * never overwrite each other's list. Deleted with the account (ON DELETE CASCADE).
 */
export class WatchlistService {
  private readonly db: Database;
  private readonly clock: Clock;

  constructor(options: { db: Database; clock: Clock }) {
    this.db = options.db;
    this.clock = options.clock;
  }

  list(userId: string): WatchlistView {
    const rows = this.db.all<{ coin_id: string }>('SELECT coin_id FROM watchlist WHERE user_id = ? ORDER BY position ASC, added_at ASC', userId);
    return { coinIds: rows.map((row) => row.coin_id), max: WATCHLIST_MAX };
  }

  /** Idempotent: adding a coin that is already there changes nothing. */
  add(userId: string, coinId: string): WatchlistView {
    assertCoinId(coinId);
    this.db.transaction(() => {
      if (this.db.get('SELECT 1 FROM watchlist WHERE user_id = ? AND coin_id = ?', userId, coinId) !== undefined) return;
      const count = Number(this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM watchlist WHERE user_id = ?', userId)?.n ?? 0);
      if (count >= WATCHLIST_MAX) {
        throw new AppError(ErrorCodes.LIMIT_REACHED, `В избранном может быть не больше ${WATCHLIST_MAX} монет`, 409, { max: WATCHLIST_MAX });
      }
      const next = Number(this.db.get<{ p: number | null }>('SELECT MAX(position) AS p FROM watchlist WHERE user_id = ?', userId)?.p ?? -1) + 1;
      this.db.run('INSERT INTO watchlist (user_id, coin_id, position, added_at) VALUES (?, ?, ?, ?)', userId, coinId, next, this.clock.now());
    });
    return this.list(userId);
  }

  /** Idempotent: removing a coin that is not there is not an error (another device removed it first). */
  remove(userId: string, coinId: string): WatchlistView {
    assertCoinId(coinId);
    this.db.run('DELETE FROM watchlist WHERE user_id = ? AND coin_id = ?', userId, coinId);
    return this.list(userId);
  }

  /**
   * Merges a list kept on a device before Phase 4 into the account: coins already on the server
   * keep their place, new ones are appended in the device order, up to the limit.
   */
  import(userId: string, coinIds: readonly string[]): WatchlistView & { readonly imported: number; readonly skipped: number } {
    for (const id of coinIds) assertCoinId(id);
    let imported = 0;
    let skipped = 0;
    this.db.transaction(() => {
      const present = new Set(this.list(userId).coinIds);
      let next = Number(this.db.get<{ p: number | null }>('SELECT MAX(position) AS p FROM watchlist WHERE user_id = ?', userId)?.p ?? -1) + 1;
      for (const id of coinIds) {
        if (present.has(id)) continue;
        if (present.size >= WATCHLIST_MAX) {
          skipped += 1;
          continue;
        }
        this.db.run('INSERT INTO watchlist (user_id, coin_id, position, added_at) VALUES (?, ?, ?, ?)', userId, id, next, this.clock.now());
        present.add(id);
        next += 1;
        imported += 1;
      }
    });
    return { ...this.list(userId), imported, skipped };
  }
}

function assertCoinId(coinId: string): void {
  if (!COIN_ID_RE.test(coinId)) throw new AppError(ErrorCodes.INVALID_REQUEST, 'coinId must be a CoinGecko id like "bitcoin"', 400);
}
