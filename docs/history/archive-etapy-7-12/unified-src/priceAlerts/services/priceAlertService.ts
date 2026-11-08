import { formatMoney, parseDecimalInput } from '../utils/format';
import type {
  AlertCondition,
  EvaluationResult,
  PriceAlert,
  PriceAlertInput,
  PriceAlertUpdate,
} from '../types/priceAlert';

/** Максимум оповещений: ограничивает нагрузку на API и число уведомлений. */
export const MAX_ALERTS = 50;

/**
 * Запас для повторного срабатывания. После срабатывания оповещение снова «взводится»,
 * только когда цена отошла от порога в обратную сторону больше чем на 0,5%.
 * Без запаса цена, колеблющаяся у порога, давала бы уведомление при каждой проверке.
 */
export const REARM_MARGIN = 0.005;

export type AlertFormValidation =
  | { ok: true; targetPrice: number }
  | { ok: false; errors: { coin?: string; targetPrice?: string } };

export interface AlertFormInput {
  coinId: string | null;
  condition: AlertCondition;
  targetPrice: string;
  currency: string;
  /** Существующие оповещения (для проверки дублей и лимита). */
  existing: PriceAlert[];
  /** id редактируемого оповещения; null — создание. */
  editingId: string | null;
}

export function validateAlertForm(input: AlertFormInput): AlertFormValidation {
  const errors: { coin?: string; targetPrice?: string } = {};

  if (!input.coinId) errors.coin = 'Выберите монету';
  else if (!input.editingId && input.existing.length >= MAX_ALERTS) {
    errors.coin = `Достигнут лимит: ${MAX_ALERTS} оповещений. Удалите ненужные.`;
  }

  const price = parseDecimalInput(input.targetPrice);
  if (input.targetPrice.trim() === '') errors.targetPrice = 'Введите целевую цену';
  else if (price === null) errors.targetPrice = 'Введите число, например 70000';
  else if (price <= 0) errors.targetPrice = 'Цена должна быть больше нуля';

  if (!errors.coin && !errors.targetPrice && input.coinId && price !== null) {
    const duplicate = input.existing.some(
      (a) =>
        a.id !== input.editingId &&
        a.coinId === input.coinId &&
        a.currency === input.currency &&
        a.condition === input.condition &&
        a.targetPrice === price,
    );
    if (duplicate) errors.targetPrice = 'Такое оповещение уже есть';
  }

  if (errors.coin || errors.targetPrice || price === null) return { ok: false, errors };
  return { ok: true, targetPrice: price };
}

export function isConditionMet(condition: AlertCondition, target: number, price: number): boolean {
  return condition === 'above' ? price >= target : price <= target;
}

/** true, если цена отошла от порога назад настолько, что оповещение может сработать снова. */
export function shouldRearm(condition: AlertCondition, target: number, price: number): boolean {
  return condition === 'above'
    ? price < target * (1 - REARM_MARGIN)
    : price > target * (1 + REARM_MARGIN);
}

/**
 * Применяет цены к оповещениям. Чистая функция.
 * - Выключенные и без известной цены: не меняются и не срабатывают.
 * - waiting + условие выполнено -> triggered (попадает в fired один раз).
 * - triggered + цена отошла от порога -> waiting (может сработать снова).
 */
export function evaluateAlerts(
  alerts: PriceAlert[],
  getPrice: (alert: PriceAlert) => number | undefined,
  now: number,
): EvaluationResult {
  const fired: PriceAlert[] = [];
  let changed = false;

  const next = alerts.map((alert) => {
    if (!alert.enabled) return alert;
    const price = getPrice(alert);
    if (typeof price !== 'number' || !Number.isFinite(price)) return alert;

    if (alert.status === 'waiting') {
      if (!isConditionMet(alert.condition, alert.targetPrice, price)) return alert;
      const triggered: PriceAlert = {
        ...alert,
        status: 'triggered',
        triggeredAt: now,
        triggeredPrice: price,
        notifiedAt: null,
        updatedAt: now,
      };
      fired.push(triggered);
      changed = true;
      return triggered;
    }

    if (shouldRearm(alert.condition, alert.targetPrice, price)) {
      changed = true;
      return { ...alert, status: 'waiting' as const, updatedAt: now };
    }
    return alert;
  });

  return { alerts: changed ? next : alerts, fired, changed };
}

export function createAlert(input: PriceAlertInput, id: string, now: number): PriceAlert {
  return {
    ...input,
    id,
    enabled: true,
    status: 'waiting',
    triggeredAt: null,
    triggeredPrice: null,
    notifiedAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

/** Изменение порога или условия сбрасывает срабатывание. */
export function applyUpdate(alert: PriceAlert, update: PriceAlertUpdate, now: number): PriceAlert {
  return {
    ...alert,
    ...update,
    status: 'waiting',
    triggeredAt: null,
    triggeredPrice: null,
    notifiedAt: null,
    updatedAt: now,
  };
}

/** При включении оповещение взводится заново. */
export function applyEnabled(alert: PriceAlert, enabled: boolean, now: number): PriceAlert {
  if (alert.enabled === enabled) return alert;
  return enabled
    ? { ...alert, enabled, status: 'waiting', triggeredAt: null, triggeredPrice: null, notifiedAt: null, updatedAt: now }
    : { ...alert, enabled, updatedAt: now };
}

export function conditionLabel(condition: AlertCondition): string {
  return condition === 'above' ? 'выше' : 'ниже';
}

export function buildNotificationContent(alert: PriceAlert, price: number): { title: string; body: string } {
  const target = formatMoney(alert.targetPrice, alert.currency);
  return {
    title: `${alert.symbol.toUpperCase()}: цена ${conditionLabel(alert.condition)} ${target}`,
    body: `${alert.name} сейчас стоит ${formatMoney(price, alert.currency)}. Порог: ${target}.`,
  };
}
