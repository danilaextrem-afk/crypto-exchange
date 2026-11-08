import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';

import { VeltrixApi } from './client';
import type { TokenStore } from './client';
import { backend } from './config';
import { MarketStream } from './marketStream';

const TOKEN_KEY = 'veltrix.session.v1';

/**
 * The session token lives in the device's secure storage (Keychain on iOS, Keystore-backed
 * storage on Android). The web build has no secure storage; there the token falls back to
 * localStorage, which is acceptable only for development previews.
 */
const secureTokens: TokenStore =
  Platform.OS === 'web'
    ? {
        load: () => AsyncStorage.getItem(TOKEN_KEY),
        save: (token) => AsyncStorage.setItem(TOKEN_KEY, token),
        clear: () => AsyncStorage.removeItem(TOKEN_KEY),
      }
    : {
        load: () => SecureStore.getItemAsync(TOKEN_KEY),
        save: (token) => SecureStore.setItemAsync(TOKEN_KEY, token),
        clear: () => SecureStore.deleteItemAsync(TOKEN_KEY),
      };

type Listener = () => void;
const expiredListeners = new Set<Listener>();

/** Fired when the server no longer accepts the stored session (expired, revoked, account deleted). */
export function onSessionExpired(listener: Listener): () => void {
  expiredListeners.add(listener);
  return () => {
    expiredListeners.delete(listener);
  };
}

/** One API client for the whole app. */
export const api = new VeltrixApi({
  baseUrl: backend?.apiUrl ?? null,
  tokens: secureTokens,
  clientName: `VeltriX ${Platform.OS}`,
  onSessionExpired: () => {
    for (const listener of [...expiredListeners]) listener();
  },
});

/** One WebSocket for every live quote and order book on screen; null if the backend is not configured. */
export const marketStream: MarketStream | null = backend === null ? null : new MarketStream({ url: backend.wsUrl });
