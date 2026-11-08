import AsyncStorage from '@react-native-async-storage/async-storage';
import type { PriceAlert } from '../types/priceAlert';

/** Ключ с версией: при смене формата увеличьте версию и добавьте миграцию. */
export const PRICE_ALERTS_STORAGE_KEY = 'veltrix.priceAlerts.v1';
const CORRUPT_BACKUP_KEY = `${PRICE_ALERTS_STORAGE_KEY}.corrupt`;

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isNumOrNull = (v: unknown): v is number | null => v === null || isNum(v);

export function isValidAlert(v: unknown): v is PriceAlert {
  if (typeof v !== 'object' || v === null) return false;
  const a = v as Record<string, unknown>;
  return (
    typeof a.id === 'string' &&
    typeof a.coinId === 'string' && a.coinId.length > 0 &&
    typeof a.name === 'string' &&
    typeof a.symbol === 'string' &&
    (a.image === null || typeof a.image === 'string') &&
    typeof a.currency === 'string' && a.currency.length > 0 &&
    (a.condition === 'above' || a.condition === 'below') &&
    isNum(a.targetPrice) && a.targetPrice > 0 &&
    typeof a.enabled === 'boolean' &&
    (a.status === 'waiting' || a.status === 'triggered') &&
    isNumOrNull(a.triggeredAt) &&
    isNumOrNull(a.triggeredPrice) &&
    isNumOrNull(a.notifiedAt) &&
    isNum(a.createdAt) &&
    isNum(a.updatedAt)
  );
}

/** Загружает оповещения. Повреждённые данные копируются в резервный ключ, а не теряются. */
export async function loadAlerts(): Promise<PriceAlert[]> {
  const raw = await AsyncStorage.getItem(PRICE_ALERTS_STORAGE_KEY);
  if (raw === null) return [];

  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      (parsed as { version?: unknown }).version === 1 &&
      Array.isArray((parsed as { alerts?: unknown }).alerts)
    ) {
      return (parsed as { alerts: unknown[] }).alerts.filter(isValidAlert);
    }
  } catch {
    // переходим к резервной копии
  }

  try {
    await AsyncStorage.setItem(CORRUPT_BACKUP_KEY, raw);
  } catch {
    // резервная копия необязательна
  }
  return [];
}

export async function saveAlerts(alerts: PriceAlert[]): Promise<void> {
  await AsyncStorage.setItem(PRICE_ALERTS_STORAGE_KEY, JSON.stringify({ version: 1, alerts }));
}

export async function clearAlerts(): Promise<void> {
  await AsyncStorage.removeItem(PRICE_ALERTS_STORAGE_KEY);
}
