import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readReleaseGates, RELEASE_GATES } from '../src/live-trading/gates.ts';
import { gatesDoc, gatesReader, liveConfig } from './live-support.ts';

describe('Signed release gate document shape', () => {
  const config = liveConfig(null);
  const now = Date.parse('2026-11-29T12:00:00Z');

  it('accepts a correctly signed complete document in the test environment', () => {
    const result = readReleaseGates(config, now, gatesReader({ text: gatesDoc() }));
    assert.deepEqual(result.reasons, []);
    assert.equal(result.views.length, RELEASE_GATES.length);
    assert.ok(result.views.every((view) => view.passed));
  });

  for (const gate of RELEASE_GATES) {
    it(`rejects malformed signed ${gate} entries without throwing`, () => {
      for (const invalid of [null, false, 123, 'PASSED', [], {}]) {
        const text = gatesDoc({ [gate]: invalid });
        const result = readReleaseGates(config, now, gatesReader({ text }));
        assert.deepEqual(result.reasons, [{ code: 'GATE_NOT_PASSED', gate }]);
        assert.deepEqual(result.views.find((view) => view.gate === gate),
          { gate, passed: false, signedAt: null });
        assert.equal(result.views.filter((view) => view.passed).length, RELEASE_GATES.length - 1);
      }
    });
  }
});
