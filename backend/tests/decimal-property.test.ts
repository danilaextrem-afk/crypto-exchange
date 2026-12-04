/** Randomised check of the money arithmetic against an independent BigInt reference (fixed seed, reproducible). */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Decimal } from '../src/common/decimal.ts';
import type { RoundingMode } from '../src/common/decimal.ts';

let seed = 0x9e3779b9;
const rnd = (n: number): number => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed % n;
};
const bigRnd = (digits: number): bigint => {
  let s = '';
  for (let i = 0; i < digits; i++) s += String(rnd(10));
  return BigInt(s);
};
const make = (): { d: Decimal; coef: bigint; scale: number } => {
  const scale = rnd(9);
  const coef = (rnd(2) === 0 ? -1n : 1n) * bigRnd(1 + rnd(18));
  const abs = (coef < 0n ? -coef : coef).toString().padStart(scale + 1, '0');
  const text = `${coef < 0n ? '-' : ''}${scale === 0 ? abs : `${abs.slice(0, abs.length - scale)}.${abs.slice(abs.length - scale)}`}`;
  return { d: Decimal.parse(text), coef, scale };
};
/** Reference rounding of n/d (d > 0) to an integer. half-up = away from zero on ties. */
function refRound(n: bigint, d: bigint, mode: RoundingMode): bigint {
  const q = n / d; // truncates toward zero
  const r = n - q * d;
  if (r === 0n) return q;
  const floor = r < 0n ? q - 1n : q;
  if (mode === 'floor') return floor;
  if (mode === 'ceil') return floor + 1n;
  const twice = (r < 0n ? -r : r) * 2n;
  if (twice < d) return q;
  return n < 0n ? q - 1n : q + 1n;
}
const MODES: RoundingMode[] = ['floor', 'ceil', 'half-up'];

describe('Decimal against a BigInt reference', () => {
  it('add, sub, mul are exact', () => {
    for (let i = 0; i < 2000; i++) {
      const a = make();
      const b = make();
      const s = Math.max(a.scale, b.scale);
      const ax = a.coef * 10n ** BigInt(s - a.scale);
      const bx = b.coef * 10n ** BigInt(s - b.scale);
      assert.ok(a.d.add(b.d).eq(Decimal.parse(fmt(ax + bx, s))), `${a.d} + ${b.d}`);
      assert.ok(a.d.sub(b.d).eq(Decimal.parse(fmt(ax - bx, s))), `${a.d} - ${b.d}`);
      assert.ok(a.d.mul(b.d).eq(Decimal.parse(fmt(a.coef * b.coef, a.scale + b.scale))), `${a.d} * ${b.d}`);
    }
  });

  it('compares equal and different scales exactly against aligned BigInt coefficients', () => {
    for (let i = 0; i < 2000; i++) {
      const a = make(), b = make();
      const scale = Math.max(a.scale, b.scale);
      const left = a.coef * 10n ** BigInt(scale - a.scale);
      const right = b.coef * 10n ** BigInt(scale - b.scale);
      assert.equal(a.d.cmp(b.d), left < right ? -1 : left > right ? 1 : 0);
      assert.equal(a.d.cmp(Decimal.parse(a.d.toString())), 0);
    }
    assert.equal(Decimal.parse('-0.01').cmp(Decimal.parse('-0.02')), 1);
    assert.equal(Decimal.parse('0.100').cmp(Decimal.parse('0.1')), 0);
    assert.equal(Decimal.parse('123456789012345678901234567890123456789').cmp(Decimal.parse('123456789012345678901234567890123456788')), 1);
  });

  it('roundToScale and toFixed follow floor / ceil / half-up (ties away from zero), also for negatives', () => {
    for (let i = 0; i < 3000; i++) {
      const a = make();
      const places = rnd(7);
      for (const mode of MODES) {
        const expected = a.scale <= places ? a.coef * 10n ** BigInt(places - a.scale) : refRound(a.coef, 10n ** BigInt(a.scale - places), mode);
        assert.equal(a.d.toFixed(places, mode), fmt(expected, places), `${a.d} ${mode} ${places}`);
      }
    }
  });

  it('div rounds like the reference and never divides a tie the wrong way', () => {
    for (let i = 0; i < 3000; i++) {
      const a = make();
      let b = make();
      while (b.coef === 0n) b = make();
      const places = rnd(9);
      for (const mode of MODES) {
        let n = a.coef * 10n ** BigInt(places + b.scale);
        let d = b.coef * 10n ** BigInt(a.scale);
        if (d < 0n) {
          n = -n;
          d = -d;
        }
        assert.equal(a.d.div(b.d, places, mode).toFixed(places), fmt(refRound(n, d, mode), places), `${a.d} / ${b.d} ${mode} ${places}`);
      }
    }
  });

  it('roundToStep lands on a multiple of the step and is never farther than one step away', () => {
    for (let i = 0; i < 2000; i++) {
      const a = make();
      const step = Decimal.parse(`0.${'0'.repeat(rnd(5))}${1 + rnd(9)}`);
      for (const mode of MODES) {
        const r = a.d.roundToStep(step, mode);
        assert.ok(r.isMultipleOf(step), `${a.d} → ${r} (${step})`);
        assert.ok(r.sub(a.d).abs().lt(step) || r.sub(a.d).abs().eq(Decimal.ZERO), `${a.d} → ${r} (${step})`);
        if (mode === 'floor') assert.ok(r.lte(a.d));
        if (mode === 'ceil') assert.ok(r.gte(a.d));
      }
    }
  });
});

function fmt(coef: bigint, scale: number): string {
  const neg = coef < 0n;
  const digits = (neg ? -coef : coef).toString().padStart(scale + 1, '0');
  const body = scale === 0 ? digits : `${digits.slice(0, digits.length - scale)}.${digits.slice(digits.length - scale)}`;
  return `${neg ? '-' : ''}${body}`;
}
