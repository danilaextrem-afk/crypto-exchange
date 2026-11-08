import type { ChartPeriod } from '../types/market';

/** Символ, который показываем, когда данных нет. */
export const NO_DATA = '—';

function isNumber(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Форматирует цену в стиле всего приложения: «$60 000,00» (неразрывный пробел между разрядами,
 * запятая перед дробной частью). Для дешёвых монет показывает больше знаков после запятой.
 * Если данных нет — возвращает «—», а не выдуманное число.
 */
export function formatPrice(
  value: number | null | undefined,
  currency: string = 'USD',
  locale: string = 'ru-RU',
): string {
  if (!isNumber(value)) return NO_DATA;
  const abs = Math.abs(value);
  const maxFractionDigits = abs >= 1 ? 2 : abs >= 0.01 ? 4 : 8;
  const sign = value < 0 ? '−' : '';
  try {
    const number = new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: maxFractionDigits }).format(abs);
    return currency === 'USD' ? `${sign}$${number}` : `${sign}${number} ${currency}`;
  } catch {
    // Нет поддержки Intl.
    return `${sign}${abs.toFixed(2).replace('.', ',')} ${currency}`;
  }
}

/** Округляет процент до сотых; null, если данных нет. */
export function roundPercent(value: number | null | undefined): number | null {
  return isNumber(value) ? Math.round(value * 100) / 100 : null;
}

/** Форматирует процент со знаком: «+1,23%», «−0,50%», «0,00%». */
export function formatPercent(value: number | null | undefined, withSign: boolean = true): string {
  const rounded = roundPercent(value);
  if (rounded === null) return NO_DATA;
  const sign = rounded > 0 ? (withSign ? '+' : '') : rounded < 0 ? '−' : '';
  return `${sign}${Math.abs(rounded).toFixed(2).replace('.', ',')}%`;
}

/** Время в формате «ЧЧ:ММ» по часовому поясу устройства. */
export function formatTime(date: Date): string {
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return `${hours}:${minutes}`;
}

/** Крупные суммы в долларах: «$1,23 трлн», «$45,60 млрд», «$7,80 млн». Если данных нет — «—». */
export function formatCompactUsd(value: number | null | undefined): string {
  if (!isNumber(value)) return NO_DATA;
  const abs = Math.abs(value);
  const sign = value < 0 ? '−' : '';
  const short = (n: number, unit: string) => `${sign}$${n.toFixed(2).replace('.', ',')} ${unit}`;
  if (abs >= 1e12) return short(abs / 1e12, 'трлн');
  if (abs >= 1e9) return short(abs / 1e9, 'млрд');
  if (abs >= 1e6) return short(abs / 1e6, 'млн');
  return formatPrice(value);
}

/**
 * Подпись времени на оси графика: для суток «ДД.ММ ЧЧ:ММ» (начало и конец суточного окна приходятся
 * на одно и то же время, без даты подписи были бы одинаковыми), для 7D и 30D «ДД.ММ», для года «ММ.ГГГГ».
 */
export function formatChartDate(timestampMs: number, period: ChartPeriod): string {
  const date = new Date(timestampMs);
  if (period === '24H') return `${String(date.getDate()).padStart(2, '0')}.${String(date.getMonth() + 1).padStart(2, '0')} ${formatTime(date)}`;
  const month = String(date.getMonth() + 1).padStart(2, '0');
  if (period === '1Y') return `${month}.${date.getFullYear()}`;
  return `${String(date.getDate()).padStart(2, '0')}.${month}`;
}

/** Подпись для экранов, где вместо «—» нужно написать словами. */
export const NO_DATA_LABEL = 'Нет данных';

/** Заменяет «—» (нет данных) на слова. Остальные значения возвращает как есть. */
export function withNoDataLabel(formatted: string): string {
  return formatted === NO_DATA ? NO_DATA_LABEL : formatted;
}

/** Подпись момента времени при касании графика: «ДД.ММ ЧЧ:ММ», для года «ДД.ММ.ГГГГ». */
export function formatTooltipDate(timestampMs: number, period: ChartPeriod): string {
  const date = new Date(timestampMs);
  const day = String(date.getDate()).padStart(2, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  if (period === '1Y') return `${day}.${month}.${date.getFullYear()}`;
  return `${day}.${month} ${formatTime(date)}`;
}
