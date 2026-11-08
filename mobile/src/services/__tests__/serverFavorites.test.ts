import { FAVORITES_STORAGE_KEY } from '../favoritesStorage';
import type { KeyValueStore } from '../favoritesStorage';
import { accountFavoritesCacheKey, createServerFavoritesStorage } from '../serverFavoritesStorage';
import type { WatchlistApi } from '../serverFavoritesStorage';

/** In-memory server with the same per-coin semantics as /v1/watchlist. */
function fakeServer(initial: string[] = []) {
  let list = [...initial];
  let offline = false;
  const calls: string[] = [];
  const guard = () => {
    if (offline) throw new Error('offline');
  };
  const api: WatchlistApi = {
    async watchlist() {
      guard();
      calls.push('get');
      return { coinIds: [...list] };
    },
    async addToWatchlist(id) {
      guard();
      calls.push(`add ${id}`);
      if (!list.includes(id)) list.push(id);
      return { coinIds: [...list] };
    },
    async removeFromWatchlist(id) {
      guard();
      calls.push(`remove ${id}`);
      list = list.filter((x) => x !== id);
      return { coinIds: [...list] };
    },
    async importWatchlist(ids) {
      guard();
      calls.push(`import ${ids.join(',')}`);
      for (const id of ids) if (!list.includes(id)) list.push(id);
      return { coinIds: [...list] };
    },
  };
  return {
    api,
    calls,
    get list() {
      return list;
    },
    set list(next: string[]) {
      list = next;
    },
    setOffline(value: boolean) {
      offline = value;
    },
  };
}

function memoryStore(initial: Record<string, string> = {}): KeyValueStore & { data: Record<string, string> } {
  const data = { ...initial };
  return {
    data,
    async getItem(key) {
      return data[key] ?? null;
    },
    async setItem(key, value) {
      data[key] = value;
    },
  };
}

describe('favourites on the server (Phase 4)', () => {
  it('moves the device-only list into the account once, then empties it', async () => {
    const server = fakeServer(['ethereum']);
    const store = memoryStore({ [FAVORITES_STORAGE_KEY]: JSON.stringify(['bitcoin', 'ethereum']) });
    const storage = createServerFavoritesStorage({ api: server.api, store, userId: 'u1' });
    expect(await storage.load()).toEqual(['ethereum', 'bitcoin']);
    expect(store.data[FAVORITES_STORAGE_KEY]).toBe('[]');
    const again = createServerFavoritesStorage({ api: server.api, store, userId: 'u1' });
    await again.load();
    expect(server.calls.filter((c) => c.startsWith('import')).length).toBe(1);
  });

  it('another account on the same phone does not receive the first account\'s device list', async () => {
    const server = fakeServer();
    const store = memoryStore({ [FAVORITES_STORAGE_KEY]: JSON.stringify(['bitcoin']) });
    await createServerFavoritesStorage({ api: server.api, store, userId: 'u1' }).load();
    const second = fakeServer();
    expect(await createServerFavoritesStorage({ api: second.api, store, userId: 'u2' }).load()).toEqual([]);
  });

  it('saves only this device\'s changes: a coin added on another device is not removed', async () => {
    const server = fakeServer(['bitcoin']);
    const storage = createServerFavoritesStorage({ api: server.api, store: memoryStore(), userId: 'u1' });
    await storage.load();
    server.list = ['bitcoin', 'solana']; // added on the other phone meanwhile
    await storage.save(['bitcoin', 'ethereum']);
    expect(server.list).toEqual(['bitcoin', 'solana', 'ethereum']);
    await storage.save(['ethereum']);
    expect(server.list).toEqual(['solana', 'ethereum']);
  });

  it('offline: shows the cached copy; unsent changes go with the next save', async () => {
    const server = fakeServer(['bitcoin']);
    const store = memoryStore();
    await createServerFavoritesStorage({ api: server.api, store, userId: 'u1' }).load();
    expect(store.data[accountFavoritesCacheKey('u1')]).toBe(JSON.stringify(['bitcoin']));

    server.setOffline(true);
    const storage = createServerFavoritesStorage({ api: server.api, store, userId: 'u1' });
    expect(await storage.load()).toEqual(['bitcoin']);
    let failed = false;
    try {
      await storage.save(['bitcoin', 'ethereum']);
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
    server.setOffline(false);
    await storage.save(['bitcoin', 'ethereum', 'solana']);
    expect(server.list).toEqual(['bitcoin', 'ethereum', 'solana']);
  });

  it('offline without a cached copy reports a load error (no invented list)', async () => {
    const server = fakeServer(['bitcoin']);
    server.setOffline(true);
    const storage = createServerFavoritesStorage({ api: server.api, store: memoryStore(), userId: 'u1' });
    let failed = false;
    try {
      await storage.load();
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
  });
});
