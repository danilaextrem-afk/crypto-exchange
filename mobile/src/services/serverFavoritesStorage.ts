import { FAVORITES_STORAGE_KEY, parseFavoriteIds } from './favoritesStorage';
import type { FavoritesStorage, KeyValueStore } from './favoritesStorage';

/** The part of the VeltriX API the synced favourites need (VeltrixApi implements it). */
export interface WatchlistApi {
  watchlist(): Promise<{ coinIds: string[] }>;
  addToWatchlist(coinId: string): Promise<{ coinIds: string[] }>;
  removeFromWatchlist(coinId: string): Promise<{ coinIds: string[] }>;
  importWatchlist(coinIds: readonly string[]): Promise<{ coinIds: string[] }>;
}

export const accountFavoritesCacheKey = (userId: string): string => `veltrix:favorites:account:${userId}`;
const importedKey = (userId: string): string => `veltrix:favorites:imported:${userId}`;

/**
 * Favourites of the signed-in account, kept on the server (Phase 4) and shared by all devices.
 *
 * - The first load after the update moves the list that used to live only on this device into the
 *   account (once; the device list is then emptied so another account on this phone does not get it).
 * - A copy is cached on the device per account: without a connection the last known list is shown.
 * - Saving sends only what changed on THIS device since its last known list (add / remove per coin),
 *   so coins added on another device are never removed by a stale list. If a step fails, the
 *   unsent changes are sent with the next save.
 */
export function createServerFavoritesStorage(options: { api: WatchlistApi; store: KeyValueStore; userId: string }): FavoritesStorage {
  const { api, store, userId } = options;
  /** The list this device last knew to be on the server, updated after every successful step. */
  let base: string[] | null = null;

  const cache = async (ids: readonly string[]): Promise<void> => {
    try {
      await store.setItem(accountFavoritesCacheKey(userId), JSON.stringify(ids));
    } catch {
      // The cache is a convenience; the server copy is the source of truth.
    }
  };

  return {
    async load() {
      try {
        let ids = (await api.watchlist()).coinIds;
        if ((await store.getItem(importedKey(userId))) === null) {
          let legacy: string[] = [];
          try {
            legacy = parseFavoriteIds(await store.getItem(FAVORITES_STORAGE_KEY));
          } catch {
            legacy = [];
          }
          if (legacy.length > 0) {
            ids = (await api.importWatchlist(legacy)).coinIds;
            await store.setItem(FAVORITES_STORAGE_KEY, '[]');
          }
          await store.setItem(importedKey(userId), '1');
        }
        base = [...ids];
        await cache(ids);
        return ids;
      } catch (error) {
        const cached = await store.getItem(accountFavoritesCacheKey(userId)).catch(() => null);
        if (cached === null) throw error;
        const ids = parseFavoriteIds(cached);
        base = [...ids];
        return ids;
      }
    },

    async save(ids) {
      const known = base ?? [];
      const wanted = new Set(ids);
      const current = [...known];
      for (const id of known) {
        if (wanted.has(id)) continue;
        await api.removeFromWatchlist(id);
        current.splice(current.indexOf(id), 1);
        base = [...current];
      }
      for (const id of ids) {
        if (current.includes(id)) continue;
        await api.addToWatchlist(id);
        current.push(id);
        base = [...current];
      }
      base = [...ids];
      await cache(ids);
    },
  };
}
