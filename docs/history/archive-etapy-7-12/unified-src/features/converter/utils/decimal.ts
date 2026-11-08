/**
 * Минимальная десятичная арифметика на BigInt (только неотрицательные числа).
 * Нужна, чтобы не терять точность на больших суммах и очень малых курсах.
 *
 * Значение = units / 10^scale.
 */
export interface Decimal {
  readonly units: bigint;
  readonly scale: number;
}

const ZERO = BigInt(0);
const ONE = BigInt(1);
const TEN = BigInt(10);

const pow10Cache = new Map<number, bigint>();

function pow10(n: number): bigint {
  let value = pow10Cache.get(n);
  if (value === undefined) {
    value = BigInt('1' + '0'.repeat(n));
    pow10Cache.set(n, value);
  }
  return value;
}

export const DECIMAL_ZERO: Decimal = { units: ZERO, scale: 0 };
export const DECIMAL_ONE: Decimal = { units: ONE, scale: 0 };

/** Убирает хвостовые нули дробной части. */
function trim(d: Decimal): Decimal {
  if (d.units === ZERO) return DECIMAL_ZERO;
  let units = d.units;
  let scale = d.scale;
  while (scale > 0 && units % TEN === ZERO) {
    units = units / TEN;
    scale -= 1;
  }
  return { units, scale };
}

const DECIMAL_RE = /^(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/;
const MAX_EXPONENT = 400;

/**
 * Разбирает строку вида "123", "123.45", "0,5", "1e-7".
 * Отрицательные числа, пустая строка и мусор → null.
 */
export function parseDecimal(input: string): Decimal | null {
  const text = input.trim().replace(',', '.');
  if (text === '') return null;
  const match = DECIMAL_RE.exec(text);
  if (!match) return null;
  const intPart = match[1] ?? '';
  const fracPart = match[2] ?? '';
  if (intPart === '' && fracPart === '') return null;
  const exponent = match[3] === undefined ? 0 : parseInt(match[3], 10);
  if (!Number.isFinite(exponent) || Math.abs(exponent) > MAX_EXPONENT) return null;

  let units = BigInt(intPart + fracPart);
  let scale = fracPart.length - exponent;
  if (scale < 0) {
    units = units * pow10(-scale);
    scale = 0;
  }
  return trim({ units, scale });
}

/** Число JS (из JSON) → Decimal через кратчайшее строковое представление. */
export function fromNumber(value: number): Decimal | null {
  if (!Number.isFinite(value) || value < 0) return null;
  return parseDecimal(String(value));
}

export function isZero(d: Decimal): boolean {
  return d.units === ZERO;
}

export function isPositive(d: Decimal): boolean {
  return d.units > ZERO;
}

export function compare(a: Decimal, b: Decimal): -1 | 0 | 1 {
  const scale = Math.max(a.scale, b.scale);
  const x = a.units * pow10(scale - a.scale);
  const y = b.units * pow10(scale - b.scale);
  return x < y ? -1 : x > y ? 1 : 0;
}

/** Точное умножение. */
export function mul(a: Decimal, b: Decimal): Decimal {
  return trim({ units: a.units * b.units, scale: a.scale + b.scale });
}

/**
 * Деление с точностью не менее `significantDigits` значащих цифр (усечение).
 * Деление на ноль → null.
 */
export function div(a: Decimal, b: Decimal, significantDigits = 30): Decimal | null {
  if (b.units === ZERO) return null;
  if (a.units === ZERO) return DECIMAL_ZERO;
  const numerator = a.units * pow10(b.scale);
  const denominator = b.units * pow10(a.scale);
  const digitsDiff = numerator.toString().length - denominator.toString().length;
  const extra = Math.max(0, significantDigits - digitsDiff + 1);
  const quotient = (numerator * pow10(extra)) / denominator;
  return trim({ units: quotient, scale: extra });
}

/** Порядок первой значащей цифры: 1234.5 → 3, 0.0123 → -2. Для нуля → null. */
export function magnitude(d: Decimal): number | null {
  if (d.units === ZERO) return null;
  return d.units.toString().length - 1 - d.scale;
}

/** Округление «half up» до `places` знаков после запятой. */
export function roundToPlaces(d: Decimal, places: number): Decimal {
  if (places < 0) throw new RangeError('places must be >= 0');
  if (d.scale <= places) return trim(d);
  const divisor = pow10(d.scale - places);
  let quotient = d.units / divisor;
  const remainder = d.units % divisor;
  if (remainder * BigInt(2) >= divisor) quotient = quotient + ONE;
  return trim({ units: quotient, scale: places });
}

/** Наименьшая единица разряда: places=3 → 0.001. */
export function unitAtPlace(places: number): Decimal {
  return { units: ONE, scale: places };
}

/**
 * Десятичная строка с точкой без группировки. `minFraction` — минимальное
 * число знаков после точки (добивается нулями).
 */
export function toPlainString(d: Decimal, minFraction = 0): string {
  const digits = d.units.toString();
  let intPart: string;
  let frac: string;
  if (d.scale === 0) {
    intPart = digits;
    frac = '';
  } else {
    const padded = digits.padStart(d.scale + 1, '0');
    intPart = padded.slice(0, padded.length - d.scale);
    frac = padded.slice(padded.length - d.scale);
  }
  if (frac.length < minFraction) frac = frac.padEnd(minFraction, '0');
  return frac.length > 0 ? `${intPart}.${frac}` : intPart;
}
