import { createMemoryTokenStore, WEB_COOKIE_SESSION } from './client';
import type { TokenStore } from './client';

/** The website stores its cookie marker, while the browser preview keeps its bearer token in memory. */
export function createBrowserTokenStore(storage: TokenStore, website: boolean): TokenStore {
  const removeLegacyBearer = async () => {
    const stored = await storage.load();
    if (stored === WEB_COOKIE_SESSION) return stored;
    if (stored !== null) await storage.clear();
    return null;
  };

  if (website) {
    return {
      load: removeLegacyBearer,
      save: (token) => token === WEB_COOKIE_SESSION ? storage.save(token) : storage.clear(),
      clear: () => storage.clear(),
    };
  }

  const memory = createMemoryTokenStore();
  let cleanup: Promise<string | null | undefined> | undefined;
  const cleanLegacy = () => cleanup ??= removeLegacyBearer().catch(() => undefined);

  return {
    load: async () => {
      await cleanLegacy();
      return memory.load();
    },
    save: async (token) => {
      await cleanLegacy();
      await memory.save(token);
    },
    clear: async () => {
      await cleanLegacy();
      await memory.clear();
    },
  };
}
