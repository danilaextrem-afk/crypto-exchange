import { Decimal } from '../src/common/decimal.ts';
import type { Level } from '../src/order-book/order-book.ts';

export const D = (value: string): Decimal => Decimal.parse(value);

export function lv(price: string, size: string): Level {
  return { price: D(price), size: D(size) };
}

export function levels(pairs: ReadonlyArray<readonly [string, string]>): Level[] {
  return pairs.map(([p, s]) => lv(p, s));
}
