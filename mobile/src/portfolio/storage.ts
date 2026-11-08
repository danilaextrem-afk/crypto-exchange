import AsyncStorage from '@react-native-async-storage/async-storage';
import type { PortfolioHolding } from './types';

/** Ключ с версией: при смене формата данных увеличьте версию и добавьте миграцию. */
export const PORTFOLIO_STORAGE_KEY = 'veltrix.portfolio.v1';
const CORRUPT_BACKUP_KEY = `${PORTFOLIO_STORAGE_KEY}.corrupt`;

interface StoredPortfolio {
  version: 1;
  holdings: PortfolioHolding[];
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

export function isValidHolding(v: unknown): v is PortfolioHolding {
  if (typeof v !== 'object' || v === null) return false;
  const h = v as Record<string, unknown>;
  return (
    typeof h.id === 'string' &&
    typeof h.coinId === 'string' &&
    h.coinId.length > 0 &&
    typeof h.name === 'string' &&
    typeof h.symbol === 'string' &&
    (h.image === null || typeof h.image === 'string') &&
    isFiniteNumber(h.quantity) &&
    h.quantity > 0 &&
    isFiniteNumber(h.avgBuyPrice) &&
    h.avgBuyPrice >= 0 &&
    isFiniteNumber(h.createdAt) &&
    isFiniteNumber(h.updatedAt)
  );
}

/** Загружает портфель. Повреждённые данные сохраняются в резервный ключ и не теряются. */
export async function loadHoldings(): Promise<PortfolioHolding[]> {
  const raw = await AsyncStorage.getItem(PORTFOLIO_STORAGE_KEY);
  if (raw === null) return [];

  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      (parsed as { version?: unknown }).version === 1 &&
      Array.isArray((parsed as { holdings?: unknown }).holdings)
    ) {
      return (parsed as { holdings: unknown[] }).holdings.filter(isValidHolding);
    }
  } catch {
    // падаем ниже в ветку резервной копии
  }

  try {
    await AsyncStorage.setItem(CORRUPT_BACKUP_KEY, raw);
  } catch {
    // резервная копия необязательна
  }
  return [];
}

export async function saveHoldings(holdings: PortfolioHolding[]): Promise<void> {
  const payload: StoredPortfolio = { version: 1, holdings };
  await AsyncStorage.setItem(PORTFOLIO_STORAGE_KEY, JSON.stringify(payload));
}

export async function clearHoldings(): Promise<void> {
  await AsyncStorage.removeItem(PORTFOLIO_STORAGE_KEY);
}
