// Minimal Jest-compatible globals on top of node:test, covering exactly what converter.test.ts uses:
// describe, it, beforeEach, afterAll and expect(...).toBe / toBeNull / toEqual / toContain / toBeCloseTo /
// toHaveLength / toThrow / rejects.toMatchObject. This is NOT Jest; it follows Jest's documented
// semantics for these matchers (toEqual ignores undefined properties and prototypes).
import assert from 'node:assert/strict';
import { after, beforeEach, describe, it } from 'node:test';
import { inspect } from 'node:util';

function isObject(v) { return typeof v === 'object' && v !== null; }

function equals(a, b) {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => equals(x, b[i]));
  }
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (!isObject(a) || !isObject(b)) return false;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)].filter((k) => a[k] !== undefined || b[k] !== undefined));
  for (const k of keys) if (!equals(a[k], b[k])) return false;
  return true;
}

function matchesObject(actual, expected) {
  if (!isObject(expected)) return equals(actual, expected);
  if (!isObject(actual)) return false;
  return Object.keys(expected).every((k) => matchesObject(actual[k], expected[k]));
}

const show = (v) => inspect(v, { depth: 4 });

function expect(actual) {
  return {
    toBe(expected) { assert.ok(Object.is(actual, expected), `expected ${show(actual)} to be ${show(expected)}`); },
    toBeNull() { assert.ok(actual === null, `expected ${show(actual)} to be null`); },
    toEqual(expected) { assert.ok(equals(actual, expected), `expected ${show(actual)} to equal ${show(expected)}`); },
    toContain(item) {
      const ok = typeof actual === 'string' ? actual.includes(item) : Array.isArray(actual) && actual.includes(item);
      assert.ok(ok, `expected ${show(actual)} to contain ${show(item)}`);
    },
    toBeCloseTo(expected, digits = 2) {
      // Jest semantics: |actual - expected| < 10^-digits / 2
      assert.ok(typeof actual === 'number' && Math.abs(actual - expected) < 10 ** -digits / 2, `expected ${show(actual)} to be close to ${show(expected)}`);
    },
    toHaveLength(n) { assert.equal(actual?.length, n, `expected length ${n}, got ${actual?.length}`); },
    toThrow(expected) {
      let thrown = null;
      try { actual(); } catch (e) { thrown = e; }
      assert.ok(thrown !== null, 'expected function to throw');
      if (typeof expected === 'string') assert.ok(String(thrown?.message).includes(expected));
      else if (expected instanceof RegExp) assert.match(String(thrown?.message), expected);
      else if (typeof expected === 'function') assert.ok(thrown instanceof expected);
    },
    rejects: {
      async toMatchObject(expected) {
        let rejected = false;
        let reason;
        try { await actual; } catch (e) { rejected = true; reason = e; }
        assert.ok(rejected, 'expected promise to reject');
        assert.ok(matchesObject(reason, expected), `expected rejection ${show(reason)} to match ${show(expected)}`);
      },
    },
  };
}

Object.assign(globalThis, { describe, it, test: it, beforeEach, afterAll: after, expect });
