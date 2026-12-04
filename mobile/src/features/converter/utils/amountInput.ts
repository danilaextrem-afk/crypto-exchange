import type { Decimal } from './decimal';
import { parseDecimal, toPlainString } from './decimal';

export const MAX_INTEGER_DIGITS = 15;
export const MAX_FRACTION_DIGITS = 18;
const MAX_INPUT_LENGTH = 128;

export type AmountInputError = 'format' | 'range';
type AmountInput = { text: string; error: null } | { text: null; error: AmountInputError };

const INVALID_FORMAT = { text: null, error: 'format' } as const;
const OUT_OF_RANGE = { text: null, error: 'range' } as const;

function normalizeMantissa(text: string): string | null {
  if (/^(?:\d+|\d*[.,]\d*)$/.test(text)) return text;
  if (/^\d{1,3}(?:[ \u00a0\u202f]\d{3})+(?:[.,]\d*)?$/.test(text)) {
    return text.replace(/[ \u00a0\u202f]/g, '');
  }
  if (/^\d{1,3}(?:,\d{3})+\.\d*$|^\d{1,3}(?:,\d{3}){2,}$/.test(text)) return text.replace(/,/g, '');
  if (/^\d{1,3}(?:\.\d{3})+,\d*$|^\d{1,3}(?:\.\d{3}){2,}$/.test(text)) return text.replace(/\./g, '');
  return null;
}

/** Сохраняет десятичный разделитель при наборе и раскрывает экспоненту без округления. */
export function validateAmountInput(raw: string): AmountInput {
  if (raw === '') return { text: '', error: null };
  if (raw.length > MAX_INPUT_LENGTH) return OUT_OF_RANGE;

  const parts = /^\+?([^eE]+)([eE][+-]?\d+)?$/.exec(raw.trim());
  if (!parts) return INVALID_FORMAT;
  const [, originalMantissa, exponent] = parts;
  const mantissa = normalizeMantissa(originalMantissa);
  if (mantissa === null) return INVALID_FORMAT;

  if (exponent !== undefined) {
    // В экспоненте «1,234» может означать как 1,234, так и 1234.
    if (/^[1-9]\d{0,2}[.,]\d{3}$/.test(originalMantissa) || !/\d/.test(mantissa)) return INVALID_FORMAT;
    const amount = parseDecimal(mantissa + exponent);
    if (amount === null || amount.scale > MAX_FRACTION_DIGITS) return OUT_OF_RANGE;
    const expanded = toPlainString(amount);
    return expanded.split('.')[0].length <= MAX_INTEGER_DIGITS ? { text: expanded, error: null } : OUT_OF_RANGE;
  }

  const separator = mantissa.search(/[.,]/);
  const integer = separator === -1 ? mantissa : mantissa.slice(0, separator);
  const fraction = separator === -1 ? '' : mantissa.slice(separator);
  const normalizedInteger = integer.replace(/^0+(?=\d)/, '') || '0';
  if (normalizedInteger.length > MAX_INTEGER_DIGITS || fraction.length > MAX_FRACTION_DIGITS + 1) return OUT_OF_RANGE;
  return { text: normalizedInteger + fraction, error: null };
}

/** Пустая строка → null. Иначе — точное десятичное число (≥ 0). */
export function parseAmountInput(text: string): Decimal | null {
  if (text.trim() === '') return null;
  return parseDecimal(text);
}
