export type ParsedNumber =
  | { readonly kind: 'empty' }
  | { readonly kind: 'ok'; readonly value: number }
  | { readonly kind: 'invalid' };

const MULTIPLIERS: Readonly<Record<string, number>> = { k: 1e3, m: 1e6, b: 1e9, t: 1e12 };

/**
 * Разбирает число, введённое пользователем в поле фильтра.
 * Понимает запятую как десятичный разделитель («1,5»), пробелы в записи («1 000») и,
 * если разрешено, суффиксы K, M, B, T («100M» = 100 000 000). Всё остальное — invalid.
 */
export function parseNumberInput(text: string, options: { readonly allowSuffix?: boolean } = {}): ParsedNumber {
  const { allowSuffix = false } = options;
  const cleaned = text.replace(/[\s\u00a0\u202f_]/g, '').replace(',', '.');
  if (cleaned === '') return { kind: 'empty' };

  const match = /^([+-]?)(\d+(?:\.\d+)?|\.\d+)([kmbt])?$/i.exec(cleaned);
  if (match === null) return { kind: 'invalid' };

  const suffix = match[3]?.toLowerCase();
  if (suffix !== undefined && !allowSuffix) return { kind: 'invalid' };

  const base = Number(match[2]) * (suffix === undefined ? 1 : MULTIPLIERS[suffix]);
  const value = match[1] === '-' ? -base : base;
  return Number.isFinite(value) ? { kind: 'ok', value } : { kind: 'invalid' };
}
