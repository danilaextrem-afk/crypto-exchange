export const NO_DATA = '—';

function withSeparators(integerPart: string): string {
  return integerPart.replace(/\B(?=(\d{3})+(?!\d))/g, '\u00A0');
}

function localize(fixed: string): string {
  const negative = fixed.startsWith('-');
  const [integer, fraction] = (negative ? fixed.slice(1) : fixed).split('.');
  const body = fraction === undefined ? withSeparators(integer) : `${withSeparators(integer)},${fraction}`;
  return negative ? `-${body}` : body;
}

/** Цена в долларах. Точность зависит от величины: у дешёвых монет нужны дополнительные знаки. */
export function formatPrice(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return NO_DATA;
  const abs = Math.abs(value);
  if (abs >= 1) return `$${localize(value.toFixed(2))}`;
  if (abs >= 0.01) return `$${localize(value.toFixed(4))}`;
  if (abs === 0) return '$0';
  if (abs >= 1e-6) return `$${localize(value.toPrecision(3))}`;
  return `$${localize(value.toFixed(12).replace(/0+$/, ''))}`;
}

/** Крупные суммы: $2,41 трлн / $84,3 млрд / $950 млн. */
export function formatCompactUsd(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return NO_DATA;
  const abs = Math.abs(value);
  if (abs >= 1e12) return `$${localize((value / 1e12).toFixed(2))} трлн`;
  if (abs >= 1e9) return `$${localize((value / 1e9).toFixed(2))} млрд`;
  if (abs >= 1e6) return `$${localize((value / 1e6).toFixed(1))} млн`;
  return formatPrice(value);
}

/** Процент со знаком: +2,41% / −1,05%. */
export function formatPercent(value: number | null | undefined, digits = 2): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return NO_DATA;
  const fixed = Math.abs(value).toFixed(digits).replace('.', ',');
  if (Number(fixed.replace(',', '.')) === 0) return `${fixed}%`;
  return `${value > 0 ? '+' : '−'}${fixed}%`;
}

/** Процент без знака (для доминирования). */
export function formatPlainPercent(value: number | null | undefined, digits = 1): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return NO_DATA;
  return `${value.toFixed(digits).replace('.', ',')}%`;
}

export function formatTime(timestampMs: number): string {
  const date = new Date(timestampMs);
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${two(date.getHours())}:${two(date.getMinutes())}`;
}

export type Trend = 'up' | 'down' | 'flat' | 'none';

export function trendOf(percent: number | null | undefined): Trend {
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return 'none';
  if (percent > 0) return 'up';
  if (percent < 0) return 'down';
  return 'flat';
}
