import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';

import { VeltrixApi } from './client';
import type { TokenStore } from './client';
import { backend, isWebsite } from './config';
import { MarketStream } from './marketStream';
import { createBrowserTokenStore } from './browserTokenStore';

const TOKEN_KEY = 'veltrix.session.v1';

/**
 * The session token lives in the device's secure storage (Keychain on iOS, Keystore-backed
 * storage on Android). On the website the server keeps the token in an HttpOnly cookie that page
 * scripts can not read; browser storage holds the sign-in marker. The browser preview keeps its
 * bearer token in memory for the lifetime of the page.
 */
const secureTokens: TokenStore =
  Platform.OS === 'web'
    ? createBrowserTokenStore({
        load: () => AsyncStorage.getItem(TOKEN_KEY),
        save: (token) => AsyncStorage.setItem(TOKEN_KEY, token),
        clear: () => AsyncStorage.removeItem(TOKEN_KEY),
      }, isWebsite)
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
  // "VeltriX web" = the website: the server answers with an HttpOnly cookie instead of the token.
  clientName: isWebsite ? 'VeltriX web' : `VeltriX ${Platform.OS === 'web' ? 'preview' : Platform.OS}`,
  onSessionExpired: () => {
    for (const listener of [...expiredListeners]) listener();
  },
});

/** One WebSocket for every live quote and order book on screen; null if the backend is not configured. */
export const marketStream: MarketStream | null = backend === null ? null : new MarketStream({ url: backend.wsUrl });
