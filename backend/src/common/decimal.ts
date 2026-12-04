/**
 * Fixed-point decimal arithmetic on top of BigInt. No floating point anywhere.
 *
 * A Decimal is `coef / 10^scale`. Values are always normalised (no trailing zeros), so two equal
 * numbers have identical `coef`/`scale` and identical `toString()`, which makes it safe to use
 * `toString()` as a Map key (the order book does).
 */

export type RoundingMode = 'floor' | 'ceil' | 'half-up';

const DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const MAX_INPUT_LENGTH = 48;
const MAX_FRACTION_DIGITS = 24;

function pow10(n: number): bigint {
  return 10n ** BigInt(n);
}

/** Integer division n/d with explicit rounding. `half-up` rounds halves away from zero. */
function divRound(n: bigint, d: bigint, mode: RoundingMode): bigint {
  if (d === 0n) throw new RangeError('Division by zero');
  const q = n / d; // truncates toward zero
  const r = n % d;
  if (r === 0n) return q;
  const negative = n < 0n !== d < 0n;
  switch (mode) {
    case 'floor':
      return negative ? q - 1n : q;
    case 'ceil':
      return negative ? q : q + 1n;
    case 'half-up': {
      const twiceR = (r < 0n ? -r : r) * 2n;
      const absD = d < 0n ? -d : d;
      if (twiceR >= absD) return negative ? q - 1n : q + 1n;
      return q;
    }
  }
}

export class Decimal {
  readonly coef: bigint;
  readonly scale: number;

  private constructor(coef: bigint, scale: number) {
    let c = coef;
    let s = scale;
    while (s > 0 && c % 10n === 0n) {
      c /= 10n;
      s -= 1;
    }
    if (c === 0n) s = 0;
    this.coef = c;
    this.scale = s;
  }

  static readonly ZERO: Decimal = new Decimal(0n, 0);
  static readonly ONE: Decimal = new Decimal(1n, 0);
  static readonly HUNDRED: Decimal = new Decimal(100n, 0);

  /** Strict parser: plain decimal notation only (no exponent, no whitespace, no "+", no NaN/Infinity). */
  static parse(input: string): Decimal {
    const value = Decimal.tryParse(input);
    if (value === null) throw new RangeError('Invalid decimal value');
    return value;
  }

  static tryParse(input: unknown): Decimal | null {
    if (typeof input !== 'string') return null;
    if (input.length === 0 || input.length > MAX_INPUT_LENGTH) return null;
    if (!DECIMAL_RE.test(input)) return null;
    const negative = input.startsWith('-');
    const body = negative ? input.slice(1) : input;
    const dot = body.indexOf('.');
    const intPart = dot === -1 ? body : body.slice(0, dot);
    const fracPart = dot === -1 ? '' : body.slice(dot + 1);
    if (fracPart.length > MAX_FRACTION_DIGITS) return null;
    const coef = BigInt(intPart + fracPart);
    return new Decimal(negative ? -coef : coef, fracPart.length);
  }

  static fromInt(value: number | bigint): Decimal {
    if (typeof value === 'number') {
      if (!Number.isSafeInteger(value)) throw new RangeError('Not a safe integer');
      return new Decimal(BigInt(value), 0);
    }
    return new Decimal(value, 0);
  }

  private static align(a: Decimal, b: Decimal): [bigint, bigint, number] {
    if (a.scale === b.scale) return [a.coef, b.coef, a.scale];
    const scale = Math.max(a.scale, b.scale);
    return [a.coef * pow10(scale - a.scale), b.coef * pow10(scale - b.scale), scale];
  }

  add(other: Decimal): Decimal {
    const [x, y, s] = Decimal.align(this, other);
    return new Decimal(x + y, s);
  }

  sub(other: Decimal): Decimal {
    const [x, y, s] = Decimal.align(this, other);
    return new Decimal(x - y, s);
  }

  mul(other: Decimal): Decimal {
    return new Decimal(this.coef * other.coef, this.scale + other.scale);
  }

  /** this / other, rounded to `decimalPlaces` fractional digits. */
  div(other: Decimal, decimalPlaces: number, mode: RoundingMode): Decimal {
    if (!Number.isInteger(decimalPlaces) || decimalPlaces < 0) throw new RangeError('Bad scale');
    const numerator = this.coef * pow10(decimalPlaces + other.scale);
    const denominator = other.coef * pow10(this.scale);
    return new Decimal(divRound(numerator, denominator, mode), decimalPlaces);
  }

  /** this * percent / 100 (exact, no rounding). */
  percentOf(percent: Decimal): Decimal {
    const product = this.mul(percent);
    return new Decimal(product.coef, product.scale + 2);
  }

  neg(): Decimal {
    return new Decimal(-this.coef, this.scale);
  }

  abs(): Decimal {
    return this.coef < 0n ? this.neg() : this;
  }

  cmp(other: Decimal): -1 | 0 | 1 {
    if (this.scale === other.scale) return this.coef < other.coef ? -1 : this.coef > other.coef ? 1 : 0;
    const [x, y] = Decimal.align(this, other);
    return x < y ? -1 : x > y ? 1 : 0;
  }

  eq(other: Decimal): boolean {
    return this.cmp(other) === 0;
  }
  lt(other: Decimal): boolean {
    return this.cmp(other) < 0;
  }
  lte(other: Decimal): boolean {
    return this.cmp(other) <= 0;
  }
  gt(other: Decimal): boolean {
    return this.cmp(other) > 0;
  }
  gte(other: Decimal): boolean {
    return this.cmp(other) >= 0;
  }

  isZero(): boolean {
    return this.coef === 0n;
  }
  isNegative(): boolean {
    return this.coef < 0n;
  }
  isPositive(): boolean {
    return this.coef > 0n;
  }

  roundToScale(decimalPlaces: number, mode: RoundingMode): Decimal {
    if (!Number.isInteger(decimalPlaces) || decimalPlaces < 0) throw new RangeError('Bad scale');
    if (this.scale <= decimalPlaces) return this;
    return new Decimal(divRound(this.coef, pow10(this.scale - decimalPlaces), mode), decimalPlaces);
  }

  /** Rounds to a whole multiple of `step` (tick size, quantity step). `step` must be positive. */
  roundToStep(step: Decimal, mode: RoundingMode): Decimal {
    if (!step.isPositive()) throw new RangeError('Step must be positive');
    const [x, y, s] = Decimal.align(this, step);
    return new Decimal(divRound(x, y, mode) * y, s);
  }

  isMultipleOf(step: Decimal): boolean {
    if (!step.isPositive()) throw new RangeError('Step must be positive');
    const [x, y] = Decimal.align(this, step);
    return x % y === 0n;
  }

  /** Plain decimal notation, never exponent. Canonical (normalised) form. */
  toString(): string {
    const negative = this.coef < 0n;
    let digits = (negative ? -this.coef : this.coef).toString();
    if (this.scale === 0) return (negative ? '-' : '') + digits;
    digits = digits.padStart(this.scale + 1, '0');
    const int = digits.slice(0, digits.length - this.scale);
    const frac = digits.slice(digits.length - this.scale);
    return `${negative ? '-' : ''}${int}.${frac}`;
  }

  /** Fixed number of fractional digits (padded with zeros), for display. */
  toFixed(decimalPlaces: number, mode: RoundingMode = 'half-up'): string {
    const rounded = this.roundToScale(decimalPlaces, mode);
    const text = rounded.toString();
    if (decimalPlaces === 0) return text;
    const dot = text.indexOf('.');
    if (dot === -1) return `${text}.${'0'.repeat(decimalPlaces)}`;
    return text + '0'.repeat(decimalPlaces - (text.length - dot - 1));
  }

  toJSON(): string {
    return this.toString();
  }
}

export function minDecimal(a: Decimal, b: Decimal): Decimal {
  return a.lte(b) ? a : b;
}

export function maxDecimal(a: Decimal, b: Decimal): Decimal {
  return a.gte(b) ? a : b;
}
