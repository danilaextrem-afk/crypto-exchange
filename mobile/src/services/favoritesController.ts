import { FavoritesStorage, mergeFavoriteIds } from './favoritesStorage';

/** load — не удалось прочитать сохранённое; save — не удалось записать. */
export type FavoritesStorageError = 'load' | 'save';

export interface FavoritesSnapshot {
  /** Идентификаторы избранных монет в порядке добавления. */
  readonly favoriteIds: readonly string[];
  /** false, пока сохранённый список ещё читается с устройства. */
  readonly isLoaded: boolean;
  /** Последняя проблема с хранилищем; null, если всё в порядке. */
  readonly storageError: FavoritesStorageError | null;
}

export interface FavoritesController {
  readonly getSnapshot: () => FavoritesSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  /** Добавляет монету в избранное, а если она уже там — убирает. */
  readonly toggle: (coinId: string) => void;
  /** Читает сохранённый список. */
  readonly start: () => void;
  /** После вызова контроллер не меняет состояние, пока его снова не запустят. */
  readonly dispose: () => void;
  /** Ждёт, пока выполнятся все поставленные в очередь операции (нужно тестам). */
  readonly whenIdle: () => Promise<void>;
}

/**
 * Вся логика избранного без привязки к React: состояние, очередь записей, ошибки хранилища.
 * Записи выполняются строго по очереди и после загрузки, а сохраняется всегда самый свежий список,
 * поэтому быстрые нажатия и ранняя запись не затирают ранее сохранённые монеты.
 */
export function createFavoritesController(storage: FavoritesStorage): FavoritesController {
  let snapshot: FavoritesSnapshot = { favoriteIds: [], isLoaded: false, storageError: null };
  let queue: Promise<void> = Promise.resolve();
  let disposed = false;
  const listeners = new Set<() => void>();

  const update = (patch: Partial<FavoritesSnapshot>): void => {
    if (disposed) return;
    snapshot = { ...snapshot, ...patch };
    listeners.forEach((listener) => listener());
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start: () => {
      disposed = false;
      queue = storage
        .load()
        .then(
          (stored) => update({ favoriteIds: mergeFavoriteIds(stored, snapshot.favoriteIds), ...(snapshot.storageError === 'load' ? { storageError: null } : {}) }),
          () => update({ storageError: 'load' }),
        )
        .then(() => update({ isLoaded: true }));
    },
    dispose: () => {
      disposed = true;
    },
    toggle: (coinId) => {
      const current = snapshot.favoriteIds;
      update({
        favoriteIds: current.includes(coinId) ? current.filter((id) => id !== coinId) : [...current, coinId],
      });
      queue = queue.then(async () => {
        try {
          await storage.save(snapshot.favoriteIds);
          update({ storageError: null });
        } catch {
          update({ storageError: 'save' });
        }
      });
    },
    whenIdle: () => queue,
  };
}
