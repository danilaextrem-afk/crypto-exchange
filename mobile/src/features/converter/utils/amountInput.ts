import type { Decimal } from './decimal';
import { parseDecimal, toPlainString } from './decimal';

export const MAX_INTEGER_DIGITS = 15;
export const MAX_FRACTION_DIGITS = 18;

/**
 * Приводит ввод пользователя к безопасному виду:
 *  - оставляет только цифры и один десятичный разделитель (точка или запятая);
 *  - минус и любые другие символы отбрасываются → отрицательные суммы невозможны;
 *  - убирает лишние ведущие нули ("007" → "7"), ".5" → "0.5";
 *  - ограничивает длину целой (15) и дробной (18) частей.
 *
 * Если в тексте есть и точка, и запятая (вставка "1,234.56"), десятичным
 * считается последний разделитель, второй — разделитель тысяч.
 */
export function sanitizeAmountInput(raw: string): string {
  // Preserve the magnitude of an exponential amount pasted from another app.
  if (/^[+-]?[\d.,]+[eE]/.test(raw.trim())) {
    const amount = parseDecimal(raw);
    if (!amount || amount.scale > MAX_FRACTION_DIGITS) return '';
    const expanded = toPlainString(amount);
    return expanded.split('.')[0].length <= MAX_INTEGER_DIGITS ? expanded : '';
  }

  let text = raw.replace(/[^0-9.,]/g, '');

  if (text.includes('.') && text.includes(',')) {
    const decimalChar = text.lastIndexOf('.') > text.lastIndexOf(',') ? '.' : ',';
    const groupChar = decimalChar === '.' ? ',' : '.';
    text = text.split(groupChar).join('');
  }

  const sepIndex = text.search(/[.,]/);
  let intPart = sepIndex === -1 ? text : text.slice(0, sepIndex);
  intPart = intPart.replace(/^0+(?=\d)/, '');
  if (intPart.length > MAX_INTEGER_DIGITS) intPart = intPart.slice(0, MAX_INTEGER_DIGITS);

  if (sepIndex === -1) return intPart;

  const separator = text.charAt(sepIndex);
  const fracPart = text
    .slice(sepIndex + 1)
    .replace(/[.,]/g, '')
    .slice(0, MAX_FRACTION_DIGITS);
  return `${intPart === '' ? '0' : intPart}${separator}${fracPart}`;
}

/** Пустая строка → null. Иначе — точное десятичное число (≥ 0). */
export function parseAmountInput(text: string): Decimal | null {
  if (text.trim() === '') return null;
  return parseDecimal(text);
}
