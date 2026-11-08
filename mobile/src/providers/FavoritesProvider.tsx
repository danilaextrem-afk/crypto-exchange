import AsyncStorage from '@react-native-async-storage/async-storage';
import { createContext, ReactNode, useContext, useEffect, useMemo, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';

import { api } from '../api/runtime';
import { useAuth } from '../auth/AuthProvider';
import { createFavoritesController, FavoritesSnapshot } from '../services/favoritesController';
import { createMemoryFavoritesStorage } from '../services/favoritesStorage';
import type { FavoritesStorage } from '../services/favoritesStorage';
import { createServerFavoritesStorage } from '../services/serverFavoritesStorage';

export type { FavoritesStorageError } from '../services/favoritesController';

interface FavoritesContextValue extends FavoritesSnapshot {
  readonly isFavorite: (coinId: string) => boolean;
  readonly toggleFavorite: (coinId: string) => void;
}

const FavoritesContext = createContext<FavoritesContextValue | null>(null);

interface FavoritesProviderProps {
  children: ReactNode;
  /** Подмена хранилища (для тестов). По умолчанию — избранное аккаунта на сервере с копией на устройстве. */
  storage?: FavoritesStorage;
}

/**
 * Единственное место, где живёт состояние избранного. Экраны читают его через useFavorites().
 * Phase 4: избранное принадлежит аккаунту и хранится на сервере — одно на всех устройствах.
 */
export function FavoritesProvider({ children, storage }: FavoritesProviderProps) {
  const { state } = useAuth();
  const userId = state.status === 'signedIn' ? state.user.id : null;
  const active = useMemo<FavoritesStorage>(
    () => storage ?? (userId !== null ? createServerFavoritesStorage({ api, store: AsyncStorage, userId }) : createMemoryFavoritesStorage()),
    [storage, userId],
  );
  const controller = useMemo(() => createFavoritesController(active), [active]);

  useEffect(() => {
    controller.start();
    return () => controller.dispose();
  }, [controller]);

  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);

  // The list could not be loaded (no connection): try again when the user comes back to the app.
  const loadFailed = snapshot.storageError === 'load';
  useEffect(() => {
    if (!loadFailed) return undefined;
    const subscription = AppState.addEventListener('change', (next) => {
      if (next === 'active') controller.start();
    });
    return () => subscription.remove();
  }, [loadFailed, controller]);

  const value = useMemo<FavoritesContextValue>(
    () => ({
      ...snapshot,
      isFavorite: (coinId) => snapshot.favoriteIds.includes(coinId),
      toggleFavorite: controller.toggle,
    }),
    [snapshot, controller],
  );

  return <FavoritesContext.Provider value={value}>{children}</FavoritesContext.Provider>;
}

export function useFavorites(): FavoritesContextValue {
  const value = useContext(FavoritesContext);
  if (value === null) {
    throw new Error('useFavorites нужно вызывать внутри <FavoritesProvider>.');
  }
  return value;
}
