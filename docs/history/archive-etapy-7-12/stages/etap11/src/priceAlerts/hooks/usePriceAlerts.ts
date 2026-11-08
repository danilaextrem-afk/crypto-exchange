import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { describeCoinGeckoError, fetchPrices } from '../services/coinGeckoService';
import {
  configureNotifications,
  getPermissionState,
  requestPermission as requestNotificationPermission,
  sendPriceAlertNotification,
} from '../services/notificationService';
import {
  MAX_ALERTS,
  applyEnabled,
  applyUpdate,
  createAlert,
  evaluateAlerts,
} from '../services/priceAlertService';
import { loadAlerts, saveAlerts } from '../services/priceAlertStorage';
import type {
  CheckStatus,
  NotificationPermissionState,
  PriceAlert,
  PriceAlertInput,
  PriceAlertUpdate,
  PriceAlertViewItem,
  PriceMap,
} from '../types/priceAlert';

/** Не чаще одного автоматического запроса в 30 секунд, чтобы не упереться в лимиты CoinGecko. */
export const MIN_INTERVAL_MS = 30_000;
const AUTO_GAP_MS = 30_000;
const FORCED_GAP_MS = 5_000;

export interface UsePriceAlertsOptions {
  /** Валюта для новых оповещений. По умолчанию 'usd'. */
  vsCurrency?: string;
  /** Интервал проверки, пока приложение активно. По умолчанию 60 с, минимум 30 с. */
  intervalMs?: number;
}

export interface UsePriceAlertsResult {
  vsCurrency: string;
  intervalMs: number;
  isLoaded: boolean;
  storageError: string | null;
  items: PriceAlertViewItem[];
  alerts: PriceAlert[];
  checkStatus: CheckStatus;
  checkError: string | null;
  lastChecked: number | null;
  permission: NotificationPermissionState;
  requestPermission: () => Promise<NotificationPermissionState>;
  checkNow: (opts?: { force?: boolean }) => Promise<void>;
  addAlert: (input: Omit<PriceAlertInput, 'currency'>) => Promise<void>;
  updateAlert: (id: string, update: PriceAlertUpdate) => Promise<void>;
  removeAlert: (id: string) => Promise<void>;
  setAlertEnabled: (id: string, enabled: boolean) => Promise<void>;
}

function createId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function usePriceAlerts(options: UsePriceAlertsOptions = {}): UsePriceAlertsResult {
  const vsCurrency = (options.vsCurrency ?? 'usd').toLowerCase();
  const intervalMs = Math.max(MIN_INTERVAL_MS, options.intervalMs ?? 60_000);

  const [alerts, setAlerts] = useState<PriceAlert[]>([]);
  const alertsRef = useRef<PriceAlert[]>([]);
  const [isLoaded, setIsLoaded] = useState(false);
  const [storageError, setStorageError] = useState<string | null>(null);

  const [prices, setPrices] = useState<Record<string, PriceMap>>({});
  const [checkStatus, setCheckStatus] = useState<CheckStatus>('idle');
  const [checkError, setCheckError] = useState<string | null>(null);
  const [lastChecked, setLastChecked] = useState<number | null>(null);
  const [permission, setPermission] = useState<NotificationPermissionState>('unknown');

  const inFlightRef = useRef(false);
  const lastAttemptRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Загрузка сохранённых оповещений и состояния разрешения.
  useEffect(() => {
    let cancelled = false;
    void configureNotifications();
    getPermissionState().then((p) => {
      if (!cancelled) setPermission(p);
    });
    loadAlerts()
      .then((stored) => {
        if (cancelled) return;
        alertsRef.current = stored;
        setAlerts(stored);
      })
      .catch(() => {
        if (!cancelled) setStorageError('Не удалось прочитать сохранённые оповещения.');
      })
      .finally(() => {
        if (!cancelled) setIsLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const commit = useCallback(async (next: PriceAlert[]) => {
    alertsRef.current = next;
    if (mountedRef.current) setAlerts(next);
    try {
      await saveAlerts(next);
      if (mountedRef.current) setStorageError(null);
    } catch {
      if (mountedRef.current) setStorageError('Не удалось сохранить оповещения на устройстве.');
    }
  }, []);

  const checkNow = useCallback(
    async (opts: { force?: boolean } = {}) => {
      if (inFlightRef.current) return;
      const gap = opts.force ? FORCED_GAP_MS : AUTO_GAP_MS;
      if (Date.now() - lastAttemptRef.current < gap) return;

      const active = alertsRef.current.filter((a) => a.enabled);
      if (active.length === 0) {
        if (mountedRef.current) {
          setCheckStatus('idle');
          setCheckError(null);
        }
        return;
      }

      inFlightRef.current = true;
      lastAttemptRef.current = Date.now();
      if (mountedRef.current) {
        setCheckStatus('loading');
        setCheckError(null);
      }

      try {
        // Один пакетный запрос на каждую валюту (обычно — один на все оповещения).
        const currencies = Array.from(new Set(active.map((a) => a.currency)));
        const fetched: Record<string, PriceMap> = {};
        for (const currency of currencies) {
          const ids = Array.from(new Set(active.filter((a) => a.currency === currency).map((a) => a.coinId)));
          fetched[currency] = await fetchPrices(ids, currency);
        }

        // Проверка прошла успешно: оцениваем по актуальному списку (пользователь мог править его во время запроса).
        const result = evaluateAlerts(alertsRef.current, (a) => fetched[a.currency]?.[a.coinId], Date.now());
        if (mountedRef.current) {
          setPrices(fetched);
          setLastChecked(Date.now());
          setCheckStatus('success');
        }

        if (result.changed) {
          // Сначала сохраняем состояние «сработало», затем уведомляем: так повтор невозможен даже при сбое.
          await commit(result.alerts);
        }

        const notifiedIds: string[] = [];
        for (const fired of result.fired) {
          if (fired.triggeredPrice === null) continue;
          const sent = await sendPriceAlertNotification(fired, fired.triggeredPrice);
          if (sent) notifiedIds.push(fired.id);
        }
        if (notifiedIds.length > 0) {
          const now = Date.now();
          await commit(
            alertsRef.current.map((a) =>
              notifiedIds.includes(a.id) && a.status === 'triggered' ? { ...a, notifiedAt: now } : a,
            ),
          );
        }
        if (result.fired.length > 0) {
          const p = await getPermissionState();
          if (mountedRef.current) setPermission(p);
        }
      } catch (e) {
        // Проверка не удалась: цены неизвестны, оповещения не срабатывают и ничего не уведомляется.
        if (mountedRef.current) {
          setCheckError(describeCoinGeckoError(e));
          setCheckStatus('error');
        }
      } finally {
        inFlightRef.current = false;
      }
    },
    [commit],
  );

  // Проверка при изменении набора активных оповещений (добавление, правка, включение).
  const checkKey = useMemo(
    () =>
      alerts
        .filter((a) => a.enabled)
        .map((a) => `${a.id}:${a.coinId}:${a.condition}:${a.targetPrice}`)
        .join('|'),
    [alerts],
  );
  useEffect(() => {
    if (isLoaded && checkKey !== '') void checkNow({ force: true });
  }, [isLoaded, checkKey, checkNow]);

  // Периодическая проверка только пока приложение на переднем плане.
  useEffect(() => {
    if (!isLoaded) return;
    let timer: ReturnType<typeof setInterval> | null = null;
    const start = () => {
      if (timer === null) timer = setInterval(() => void checkNow(), intervalMs);
    };
    const stop = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
    if (AppState.currentState === 'active') start();
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        start();
        void checkNow();
        void getPermissionState().then((p) => {
          if (mountedRef.current) setPermission(p);
        });
      } else {
        stop();
      }
    });
    return () => {
      stop();
      subscription.remove();
    };
  }, [isLoaded, intervalMs, checkNow]);

  const requestPermission = useCallback(async () => {
    const result = await requestNotificationPermission();
    if (mountedRef.current) setPermission(result);
    return result;
  }, []);

  const addAlert = useCallback(
    async (input: Omit<PriceAlertInput, 'currency'>) => {
      if (alertsRef.current.length >= MAX_ALERTS) {
        throw new Error(`Достигнут лимит: ${MAX_ALERTS} оповещений.`);
      }
      const alert = createAlert({ ...input, currency: vsCurrency }, createId(), Date.now());
      await commit([...alertsRef.current, alert]);
    },
    [commit, vsCurrency],
  );

  const updateAlert = useCallback(
    async (id: string, update: PriceAlertUpdate) => {
      const now = Date.now();
      await commit(alertsRef.current.map((a) => (a.id === id ? applyUpdate(a, update, now) : a)));
    },
    [commit],
  );

  const removeAlert = useCallback(
    async (id: string) => {
      await commit(alertsRef.current.filter((a) => a.id !== id));
    },
    [commit],
  );

  const setAlertEnabled = useCallback(
    async (id: string, enabled: boolean) => {
      const now = Date.now();
      await commit(alertsRef.current.map((a) => (a.id === id ? applyEnabled(a, enabled, now) : a)));
    },
    [commit],
  );

  const items = useMemo<PriceAlertViewItem[]>(
    () =>
      alerts.map((alert) => {
        const price = prices[alert.currency]?.[alert.coinId];
        return { alert, currentPrice: typeof price === 'number' ? price : null };
      }),
    [alerts, prices],
  );

  return {
    vsCurrency,
    intervalMs,
    isLoaded,
    storageError,
    items,
    alerts,
    checkStatus,
    checkError,
    lastChecked,
    permission,
    requestPermission,
    checkNow,
    addAlert,
    updateAlert,
    removeAlert,
    setAlertEnabled,
  };
}
