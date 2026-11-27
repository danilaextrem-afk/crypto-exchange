import { Decimal } from './decimal.ts';
import { AppError, ErrorCodes } from './errors.ts';

/** Request validation helpers. No Node.js-specific imports. */

export function badRequest(message: string, details?: Record<string, unknown>): AppError {
  return new AppError(ErrorCodes.INVALID_REQUEST, message, 400, details);
}

interface StringRule {
  readonly min?: number;
  readonly max: number;
  readonly pattern?: RegExp;
  /** Default true. Passwords are the exception: they are taken exactly as typed. */
  readonly trim?: boolean;
  readonly hint?: string;
}

/**
 * Strict reader for a JSON object body. Collects every problem, rejects unknown fields, and never
 * echoes submitted values back (they may be passwords).
 */
export class BodyReader {
  private readonly body: Record<string, unknown>;
  private readonly problems: string[] = [];
  private readonly known = new Set<string>();

  private constructor(body: Record<string, unknown>) {
    this.body = body;
  }

  static from(body: unknown): BodyReader {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw badRequest('Body must be a JSON object');
    return new BodyReader(body as Record<string, unknown>);
  }

  has(name: string): boolean {
    return this.body[name] !== undefined;
  }

  /** For nullable fields: marks the field as known and tells whether it is an explicit null. */
  isNull(name: string): boolean {
    this.known.add(name);
    return this.body[name] === null;
  }

  private value(name: string): unknown {
    this.known.add(name);
    return this.body[name];
  }

  optionalString(name: string, rule: StringRule): string | undefined {
    const raw = this.value(name);
    if (raw === undefined) return undefined;
    if (typeof raw !== 'string') {
      this.problems.push(`${name} must be a string`);
      return undefined;
    }
    const text = rule.trim === false ? raw : raw.trim();
    const min = rule.min ?? 1;
    if ([...text].length < min || [...text].length > rule.max) {
      this.problems.push(`${name} must be ${min}-${rule.max} characters`);
      return undefined;
    }
    if (rule.pattern !== undefined && !rule.pattern.test(text)) {
      this.problems.push(rule.hint ?? `${name} has an invalid format`);
      return undefined;
    }
    return text;
  }

  string(name: string, rule: StringRule): string {
    if (this.body[name] === undefined) {
      this.known.add(name);
      this.problems.push(`${name} is required`);
      return '';
    }
    return this.optionalString(name, rule) ?? '';
  }

  optionalBoolean(name: string): boolean | undefined {
    const raw = this.value(name);
    if (raw === undefined) return undefined;
    if (typeof raw !== 'boolean') {
      this.problems.push(`${name} must be true or false`);
      return undefined;
    }
    return raw;
  }

  optionalOneOf<T extends string>(name: string, allowed: readonly T[]): T | undefined {
    const raw = this.value(name);
    if (raw === undefined) return undefined;
    const match = allowed.find((candidate) => candidate === raw);
    if (match === undefined) this.problems.push(`${name} must be one of: ${allowed.join(', ')}`);
    return match;
  }

  oneOf<T extends string>(name: string, allowed: readonly T[]): T {
    if (this.body[name] === undefined) {
      this.known.add(name);
      this.problems.push(`${name} is required (one of: ${allowed.join(', ')})`);
      return allowed[0] as T;
    }
    return this.optionalOneOf(name, allowed) ?? (allowed[0] as T);
  }

  /** Money and quantities travel as decimal strings ("0.001"), never JSON numbers. */
  optionalDecimal(name: string, options: { positive?: boolean; maxDigits?: number } = {}): Decimal | undefined {
    const raw = this.value(name);
    if (raw === undefined) return undefined;
    const parsed = typeof raw === 'string' && raw.length <= (options.maxDigits ?? 40) ? Decimal.tryParse(raw) : null;
    if (parsed === null) {
      this.problems.push(`${name} must be a plain decimal string, e.g. "0.5"`);
      return undefined;
    }
    if (options.positive === true && !parsed.isPositive()) {
      this.problems.push(`${name} must be greater than 0`);
      return undefined;
    }
    return parsed;
  }

  decimal(name: string, options: { positive?: boolean } = {}): Decimal {
    if (this.body[name] === undefined) {
      this.known.add(name);
      this.problems.push(`${name} is required`);
      return Decimal.ZERO;
    }
    return this.optionalDecimal(name, options) ?? Decimal.ZERO;
  }

  optionalStringArray(name: string, rule: StringRule & { maxItems: number }): string[] | undefined {
    const raw = this.value(name);
    if (raw === undefined) return undefined;
    if (!Array.isArray(raw) || raw.length > rule.maxItems || raw.some((item) => typeof item !== 'string')) {
      this.problems.push(`${name} must be an array of at most ${rule.maxItems} strings`);
      return undefined;
    }
    const items = raw as string[];
    if (items.some((item) => item.length < (rule.min ?? 1) || item.length > rule.max || (rule.pattern !== undefined && !rule.pattern.test(item)))) {
      this.problems.push(rule.hint ?? `${name} contains an invalid item`);
      return undefined;
    }
    return items;
  }

  optionalArray(name: string, maxItems: number): unknown[] | undefined {
    const raw = this.value(name);
    if (raw === undefined) return undefined;
    if (!Array.isArray(raw) || raw.length > maxItems) {
      this.problems.push(`${name} must be an array of at most ${maxItems} items`);
      return undefined;
    }
    return raw;
  }

  /** A nested JSON object, as a BodyReader of its own (strict: its unknown fields are reported by its finish()). */
  optionalObject(name: string): BodyReader | undefined {
    const raw = this.value(name);
    if (raw === undefined) return undefined;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      this.problems.push(`${name} must be an object`);
      return undefined;
    }
    return new BodyReader(raw as Record<string, unknown>);
  }

  /** Throws 400 listing every problem (and unknown fields). Call after reading all fields. */
  finish(): void {
    const unknown = Object.keys(this.body).filter((key) => !this.known.has(key));
    if (unknown.length > 0) this.problems.push(`unknown fields: ${unknown.slice(0, 10).join(', ')}`);
    if (this.problems.length > 0) throw badRequest(this.problems[0] ?? 'Invalid request', { problems: this.problems.slice(0, 20) });
  }
}

/** Parses a positive integer query parameter. */
export function intParam(url: URL, name: string, fallback: number, min: number, max: number): number {
  const text = url.searchParams.get(name);
  if (text === null) return fallback;
  if (!/^\d{1,9}$/.test(text)) throw badRequest(`${name} must be an integer between ${min} and ${max}`);
  const value = Number(text);
  if (value < min || value > max) throw badRequest(`${name} must be an integer between ${min} and ${max}`);
  return value;
}

/** Opaque newest-first pagination cursor: the `seq` of the last item of the previous page. */
export function cursorParam(url: URL): number | null {
  const text = url.searchParams.get('before');
  if (text === null || text === '') return null;
  if (!/^\d{1,15}$/.test(text)) throw badRequest('before must be a cursor returned by the previous page');
  return Number(text);
}

/**
 * Converts a JSON number (e.g. a CoinGecko price) to a plain decimal string without going through
 * exponent notation: 1e-7 -> "0.0000001". Uses the shortest round-trip representation of the double,
 * so no digits are invented. Returns null for non-finite numbers.
 */
export function plainDecimalFromNumber(value: number): string | null {
  if (!Number.isFinite(value)) return null;
  const text = String(value);
  const match = /^(-?)(\d+)(?:\.(\d+))?e([+-]\d+)$/i.exec(text);
  if (match === null) return text;
  const sign = match[1] ?? '';
  const digits = (match[2] ?? '') + (match[3] ?? '');
  const pointAt = (match[2] ?? '').length + Number(match[4]);
  let result: string;
  if (pointAt <= 0) result = `0.${'0'.repeat(-pointAt)}${digits}`;
  else if (pointAt >= digits.length) result = digits + '0'.repeat(pointAt - digits.length);
  else result = `${digits.slice(0, pointAt)}.${digits.slice(pointAt)}`;
  result = result.replace(/^0+(?=\d)/, '');
  if (result.includes('.')) result = result.replace(/\.?0+$/, '');
  return sign + result;
}
