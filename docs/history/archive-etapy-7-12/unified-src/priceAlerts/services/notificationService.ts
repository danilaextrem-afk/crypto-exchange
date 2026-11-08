import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';
import { buildNotificationContent } from './priceAlertService';
import type { NotificationPermissionState, PriceAlert } from '../types/priceAlert';

export const ANDROID_CHANNEL_ID = 'price-alerts';

let configured = false;

/**
 * Настраивает показ уведомлений, пока приложение открыто, и канал Android.
 * ВНИМАНИЕ: setNotificationHandler глобален. Если проект уже его задаёт,
 * удалите этот вызов и оставьте существующий обработчик (см. INTEGRATION.md).
 */
export async function configureNotifications(): Promise<void> {
  if (configured) return;
  configured = true;
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldPlaySound: false,
      shouldSetBadge: false,
      shouldShowBanner: true,
      shouldShowList: true,
    }),
  });
  if (Platform.OS === 'android') {
    try {
      await Notifications.setNotificationChannelAsync(ANDROID_CHANNEL_ID, {
        name: 'Ценовые оповещения',
        importance: Notifications.AndroidImportance.HIGH,
      });
    } catch {
      // без канала уведомления могут показываться в канале по умолчанию
    }
  }
}

export async function getPermissionState(): Promise<NotificationPermissionState> {
  try {
    const p = await Notifications.getPermissionsAsync();
    if (p.granted) return 'granted';
    return p.status === Notifications.PermissionStatus.UNDETERMINED ? 'undetermined' : 'denied';
  } catch {
    return 'unknown';
  }
}

/** Показывает системный запрос разрешения (если система ещё позволяет). */
export async function requestPermission(): Promise<NotificationPermissionState> {
  try {
    await configureNotifications(); // на Android 13+ канал создаётся до запроса
    const current = await Notifications.getPermissionsAsync();
    if (current.granted) return 'granted';
    if (current.status !== Notifications.PermissionStatus.UNDETERMINED && current.canAskAgain === false) {
      return 'denied';
    }
    const result = await Notifications.requestPermissionsAsync();
    return result.granted ? 'granted' : 'denied';
  } catch {
    return 'unknown';
  }
}

/**
 * Показывает локальное уведомление о сработавшем оповещении.
 * true — только если уведомление действительно передано системе.
 */
export async function sendPriceAlertNotification(alert: PriceAlert, price: number): Promise<boolean> {
  if ((await getPermissionState()) !== 'granted') return false;
  const { title, body } = buildNotificationContent(alert, price);
  try {
    await Notifications.scheduleNotificationAsync({
      content: { title, body, data: { alertId: alert.id, coinId: alert.coinId } },
      // trigger: null — показать сразу. На Android указываем канал.
      trigger: Platform.OS === 'android' ? { channelId: ANDROID_CHANNEL_ID } : null,
    });
    return true;
  } catch {
    return false;
  }
}

/** Подписка на нажатие по уведомлению оповещения. Возвращает функцию отписки. */
export function addPriceAlertTapListener(
  onTap: (data: { alertId: string; coinId: string }) => void,
): () => void {
  const subscription = Notifications.addNotificationResponseReceivedListener((response) => {
    const data = response.notification.request.content.data;
    const alertId = data?.alertId;
    const coinId = data?.coinId;
    if (typeof alertId === 'string' && typeof coinId === 'string') onTap({ alertId, coinId });
  });
  return () => subscription.remove();
}
