import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';

import { describeError } from '../../api/client';
import type { CreateAlertRequest, PriceAlertView } from '../../api/contracts';
import { api } from '../../api/runtime';
import { configureNotifications, getPermissionState, requestPermission as requestNotificationPermission } from '../services/notificationService';
import { MAX_ALERTS } from '../services/priceAlertService';
import { clearAlerts, loadAlerts } from '../services/priceAlertStorage';
import type {
  CheckStatus,
  NotificationPermissionState,
  PriceAlert,
  PriceAlertInput,
  PriceAlertUpdate,
  PriceAlertViewItem,
} from '../types/priceAlert';

/**
 * VeltriX 1.0: price alerts live on the server and are checked there about once a minute, even
 * while the app is closed (backend/src/alerts). This hook keeps the stage 11 interface, so the
 * screen and its components did not change; it now talks to the API instead of AsyncStorage.
 * Alerts created on the device before 1.0 are moved to the account once, then removed locally.
 */
export const MIN_INTERVAL_MS = 30_000;

export interface UsePriceAlertsOptions {
  /** Currency of new alerts. Default 'usd'. */
  vsCurrency?: string;
  /** How often the list is refreshed from the server while the screen is open (min 30 s). */
  intervalMs?: number;
}

export interface UsePriceAlertsResult {
  vsCurrency: string;
  /** How often the SERVER checks prices. */
  intervalMs: number;
  isLoaded: boolean;
  storageError: string | null;
  /** One-time message after on-device alerts were moved to the account. */
  migrationNotice: string | null;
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

/** Number typed in the form -> plain decimal string for the API (never exponent notation). */
export function toDecimalString(value: number): string {
  const text = String(value);
  const match = /^(\d+)(?:\.(\d+))?e([+-]\d+)$/i.exec(text);
  if (match === null) return text;
  const digits = (match[1] ?? '') + (match[2] ?? '');
  const point = (match[1] ?? '').length + Number(match[3]);
  if (point <= 0) return `0.${'0'.repeat(-point)}${digits}`.replace(/0+$/, '');
  if (point >= digits.length) return digits + '0'.repeat(point - digits.length);
  return `${digits.slice(0, point)}.${digits.slice(point)}`;
}

/** Server view (decimal strings) -> the stage 11 display model. Numbers are for display only. */
function toPriceAlert(view: PriceAlertView): PriceAlert {
  return {
    id: view.id,
    coinId: view.coinId,
    name: view.name,
    symbol: view.symbol,
    image: view.image,
    currency: view.currency,
    condition: view.condition,
    targetPrice: Number(view.targetPrice),
    changePercent: view.changePercent === null || view.changePercent === undefined ? null : Number(view.changePercent),
    basePrice: view.basePrice === null || view.basePrice === undefined ? null : Number(view.basePrice),
    enabled: view.enabled,
    status: view.status,
    triggeredAt: view.triggeredAt,
    triggeredPrice: view.triggeredPrice === null ? null : Number(view.triggeredPrice),
    // The server always records a notification when an alert fires.
    notifiedAt: view.triggeredAt,
    createdAt: view.createdAt,
    updatedAt: view.updatedAt,
  };
}

function toRequest(alert: Omit<PriceAlertInput, 'currency'> & { currency: string }): CreateAlertRequest {
  return {
    coinId: alert.coinId,
    symbol: alert.symbol,
    name: alert.name.slice(0, 80),
    image: alert.image !== null && alert.image.startsWith('https://') ? alert.image : null,
    currency: alert.currency,
    condition: alert.condition,
    ...(alert.changePercent !== undefined ? { changePercent: toDecimalString(alert.changePercent) } : { targetPrice: toDecimalString(alert.targetPrice) }),
  };
}

export function usePriceAlerts(options: UsePriceAlertsOptions = {}): UsePriceAlertsResult {
  const vsCurrency = (options.vsCurrency ?? 'usd').toLowerCase();
  const refreshMs = Math.max(MIN_INTERVAL_MS, options.intervalMs ?? 60_000);
  const [views, setViews] = useState<PriceAlertView[]>([]);
  const [serverInterval, setServerInterval] = useState(60_000);
  const [isLoaded, setIsLoaded] = useState(false);
  const [checkStatus, setCheckStatus] = useState<CheckStatus>('idle');
  const [checkError, setCheckError] = useState<string | null>(null);
  const [lastChecked, setLastChecked] = useState<number | null>(null);
  const [permission, setPermission] = useState<NotificationPermissionState>('unknown');
  const [migrationNotice, setMigrationNotice] = useState<string | null>(null);
  const [storageError, setStorageError] = useState<string | null>(null);
  const mounted = useRef(true);

  const load = useCallback(async () => {
    setCheckStatus('loading');
    try {
      const result = await api.alerts();
      if (!mounted.current) return;
      setViews(result.alerts);
      setServerInterval(result.checkIntervalMs);
      setCheckStatus('success');
      setCheckError(null);
      setLastChecked(result.alerts.reduce<number | null>((max, a) => (a.lastCheckedAt !== null && (max === null || a.lastCheckedAt > max) ? a.lastCheckedAt : max), null));
    } catch (error) {
      if (!mounted.current) return;
      setCheckStatus('error');
      setCheckError(describeError(error));
    } finally {
      if (mounted.current) setIsLoaded(true);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void configureNotifications();
    void getPermissionState().then((p) => mounted.current && setPermission(p));
    void (async () => {
      // One-time move of stage 11 on-device alerts into the account.
      try {
        const local = await loadAlerts();
        if (local.length > 0) {
          const result = await api.importAlerts(local.map((a) => toRequest({ ...a, changePercent: undefined })));
          await clearAlerts();
          if (mounted.current) setMigrationNotice(`Оповещения с этого устройства перенесены в аккаунт: ${result.imported}${result.skipped > 0 ? `, пропущено повторов: ${result.skipped}` : ''}.`);
        }
      } catch {
        if (mounted.current) setStorageError('Не удалось перенести оповещения с устройства в аккаунт. Попробуем снова при следующем открытии.');
      }
      await load();
    })();
    const timer = setInterval(() => {
      if (AppState.currentState === 'active') void load();
    }, refreshMs);
    return () => {
      mounted.current = false;
      clearInterval(timer);
    };
  }, [load, refreshMs]);

  const alerts = useMemo(() => views.map(toPriceAlert), [views]);
  const items = useMemo<PriceAlertViewItem[]>(
    () => alerts.map((alert, index) => ({ alert, currentPrice: views[index]?.lastPrice === null || views[index] === undefined ? null : Number(views[index]?.lastPrice) })),
    [alerts, views],
  );

  const mutate = useCallback(
    async (action: () => Promise<unknown>) => {
      try {
        await action();
        await load();
      } catch (error) {
        setCheckError(describeError(error));
        throw error;
      }
    },
    [load],
  );

  return {
    vsCurrency,
    intervalMs: serverInterval,
    isLoaded,
    storageError,
    migrationNotice,
    items,
    alerts,
    checkStatus,
    checkError,
    lastChecked,
    permission,
    requestPermission: async () => {
      const next = await requestNotificationPermission();
      if (mounted.current) setPermission(next);
      return next;
    },
    checkNow: async () => load(),
    addAlert: async (input) => {
      if (views.length >= MAX_ALERTS) throw new Error(`Не больше ${MAX_ALERTS} оповещений`);
      await mutate(() => api.createAlert(toRequest({ ...input, currency: vsCurrency })));
    },
    updateAlert: (id, update) => mutate(() => api.updateAlert(id, { condition: update.condition, targetPrice: toDecimalString(update.targetPrice) })),
    removeAlert: (id) => mutate(() => api.deleteAlert(id)),
    setAlertEnabled: (id, enabled) => mutate(() => api.updateAlert(id, { enabled })),
  };
}
