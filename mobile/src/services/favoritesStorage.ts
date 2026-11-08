/** Где хранится список избранного. Экраны и провайдер работают только с этим интерфейсом. */
export interface FavoritesStorage {
  load(): Promise<string[]>;
  save(ids: readonly string[]): Promise<void>;
}

/** Минимум, который нужен от хранилища «ключ-значение». AsyncStorage этому интерфейсу соответствует. */
export interface KeyValueStore {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

/** Ключ в хранилище устройства. Версия в названии позволит безопасно сменить формат позже. */
export const FAVORITES_STORAGE_KEY = 'veltrix:favorites:v1';

/**
 * Разбирает сохранённую строку в список идентификаторов монет.
 * Пустое хранилище (null) — это пустой список. Битый JSON или неверный формат — ошибка.
 * В хранилище лежат только идентификаторы монет, никаких ключей и секретов.
 */
export function parseFavoriteIds(raw: string | null): string[] {
  if (raw === null) return [];
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error('Сохранённое избранное имеет неверный формат');
  }
  const ids = (parsed as unknown[]).filter((item): item is string => typeof item === 'string' && item.length > 0);
  return [...new Set(ids)];
}

/** Объединяет сохранённый список и список, собранный в памяти, без повторов. */
export function mergeFavoriteIds(stored: readonly string[], local: readonly string[]): string[] {
  return [...new Set([...stored, ...local])];
}

export function createKeyValueFavoritesStorage(store: KeyValueStore, key: string = FAVORITES_STORAGE_KEY): FavoritesStorage {
  return {
    load: async () => parseFavoriteIds(await store.getItem(key)),
    save: async (ids) => {
      await store.setItem(key, JSON.stringify(ids));
    },
  };
}

/** Хранит избранное только в памяти. Нужно для тестов и как запасной вариант. */
export function createMemoryFavoritesStorage(initial: readonly string[] = []): FavoritesStorage {
  let stored: string[] = [...initial];
  return {
    load: async () => [...stored],
    save: async (ids) => {
      stored = [...ids];
    },
  };
}
