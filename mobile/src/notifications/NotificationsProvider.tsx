import * as Notifications from 'expo-notifications';
import { createContext, ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, Platform } from 'react-native';

import { api } from '../api/runtime';
import { useAuth } from '../auth/AuthProvider';
import { ANDROID_CHANNEL_ID, configureNotifications, getPermissionState } from '../priceAlerts/services/notificationService';

const POLL_MS = 30_000;

interface NotificationsContextValue {
  readonly unreadCount: number;
  refresh(): Promise<void>;
}

const NotificationsContext = createContext<NotificationsContextValue>({ unreadCount: 0, refresh: async () => {} });

/**
 * Keeps the unread badge current and, when the user allowed it (setting "deviceNotifications" and
 * the system permission), shows NEW server notifications (fills, price alerts, security) as
 * system notifications while the app is running. Polls every 30 s in the foreground only.
 */
export function NotificationsProvider({ children }: { children: ReactNode }) {
  const { state } = useAuth();
  const signedIn = state.status === 'signedIn';
  const deviceNotifications = signedIn && state.settings.deviceNotifications;
  const [unreadCount, setUnreadCount] = useState(0);
  const seen = useRef<Set<string> | null>(null);
  const deviceRef = useRef(deviceNotifications);
  deviceRef.current = deviceNotifications;

  const refresh = useCallback(async () => {
    if (!signedIn) return;
    try {
      const list = await api.notifications({ limit: 20, unreadOnly: true });
      setUnreadCount(list.unreadCount);
      const known = seen.current;
      seen.current = new Set([...(known ?? []), ...list.items.map((n) => n.id)]);
      if (known === null || !deviceRef.current) return; // first poll = baseline, nothing is re-announced
      const fresh = list.items.filter((n) => !known.has(n.id));
      if (fresh.length === 0 || (await getPermissionState()) !== 'granted') return;
      await configureNotifications();
      for (const item of fresh.slice(0, 3)) {
        await Notifications.scheduleNotificationAsync({
          content: { title: item.title, body: item.body, data: { notificationId: item.id, ...item.data } },
          trigger: Platform.OS === 'android' ? { channelId: ANDROID_CHANNEL_ID } : null,
        });
      }
    } catch {
      // offline or signed out: the badge keeps its last value, the next poll retries
    }
  }, [signedIn]);

  useEffect(() => {
    if (!signedIn) {
      setUnreadCount(0);
      seen.current = null;
      return;
    }
    void refresh();
    let timer: ReturnType<typeof setInterval> | null = setInterval(() => void refresh(), POLL_MS);
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'active') {
        void refresh();
        if (timer === null) timer = setInterval(() => void refresh(), POLL_MS);
      } else if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    });
    return () => {
      if (timer !== null) clearInterval(timer);
      sub.remove();
    };
  }, [signedIn, refresh]);

  const value = useMemo(() => ({ unreadCount, refresh }), [unreadCount, refresh]);
  return <NotificationsContext.Provider value={value}>{children}</NotificationsContext.Provider>;
}

export function useNotificationsBadge(): NotificationsContextValue {
  return useContext(NotificationsContext);
}
