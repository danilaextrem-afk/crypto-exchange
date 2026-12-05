import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DenyAllGate } from '../src/live-trading/compliance.ts';
import { LiveGates, readReleaseGates, RELEASE_GATES } from '../src/live-trading/gates.ts';
import { gatesDoc, gatesReader, liveConfig } from './live-support.ts';

describe('Signed release gate document shape', () => {
  const config = liveConfig(null);
  const now = Date.parse('2026-11-29T12:00:00Z');
  const approval = { status: 'PASSED', evidence: ['synthetic evidence'], signedBy: 'Test Owner', signedAt: '2026-11-29T12:00Z' };

  const parse = (at: number, read: ReturnType<typeof gatesReader>) => readReleaseGates(config, at, () => true, read);

  it('accepts a correctly signed complete document in the test environment', () => {
    const result = parse(now, gatesReader({ text: gatesDoc() }));
    assert.deepEqual(result.reasons, []);
    assert.equal(result.views.length, RELEASE_GATES.length);
    assert.ok(result.views.every((view) => view.passed));
  });

  it('refuses missing or invalid signed sequences and closes when the sequence store is unavailable', () => {
    for (const sequence of [undefined, null, 0, '1', 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      const read = gatesReader({ text: JSON.stringify({ ...JSON.parse(gatesDoc()), sequence }) });
      assert.deepEqual(parse(now, read).reasons, [{ code: 'GATES_FILE_INVALID' }]);
    }
    const read = gatesReader({ text: gatesDoc() });
    const result = readReleaseGates(config, now, () => { throw new Error('test store unavailable'); }, read);
    assert.deepEqual(result.reasons, [{ code: 'GATES_SEQUENCE_UNAVAILABLE' }]);
    assert.ok(result.views.every((view) => !view.passed));
  });

  for (const gate of RELEASE_GATES) {
    it(`requires a signed expiry for ${gate}`, () => {
      const read = gatesReader({ text: gatesDoc({ [gate]: approval }) });
      assert.deepEqual(parse(now, read).reasons, [{ code: 'GATE_NOT_PASSED', gate }]);
    });

    it(`rejects malformed signed ${gate} entries without throwing`, () => {
      for (const invalid of [null, false, 123, 'PASSED', [], {}]) {
        const text = gatesDoc({ [gate]: invalid });
        const result = parse(now, gatesReader({ text }));
        assert.deepEqual(result.reasons, [{ code: 'GATE_NOT_PASSED', gate }]);
        assert.deepEqual(result.views.find((view) => view.gate === gate),
          { gate, passed: false, signedAt: null });
        assert.equal(result.views.filter((view) => view.passed).length, RELEASE_GATES.length - 1);
      }
    });
  }

  it('accepts a signoff from its signing time up to its exclusive expiry', () => {
    const read = gatesReader({ text: gatesDoc({ technical: { ...approval, expiresAt: '2026-11-29T12:00:00.1Z' } }) });
    assert.deepEqual(parse(now - 1, read).reasons, [{ code: 'GATE_NOT_PASSED', gate: 'technical' }]);
    assert.deepEqual(parse(now, read).reasons, []);
    assert.deepEqual(parse(now + 99, read).reasons, []);
    assert.deepEqual(parse(now + 100, read).reasons, [{ code: 'GATE_NOT_PASSED', gate: 'technical' }]);
  });

  it('global and cancel checks both re-evaluate the expiry of a previously valid signoff', () => {
    let clock = now;
    const gates = new LiveGates({
      config, now: () => clock, liveFlagOn: () => true, hasActiveLink: () => false, strongAuth: () => false,
      compliance: new DenyAllGate(),
      acceptSequence: () => true,
      readFile: gatesReader({ text: gatesDoc({ technical: { ...approval, expiresAt: '2026-11-29T12:01Z' } }) }),
    });
    assert.equal(gates.global().open, true);
    assert.equal(gates.cancelPath().open, true);
    clock += 60_000;
    const expired = [{ code: 'GATE_NOT_PASSED', gate: 'technical' }];
    assert.deepEqual(gates.global().reasons, expired);
    assert.deepEqual(gates.cancelPath().reasons, expired);
  });

  it('rejects invalid UTC and calendar dates, a zero validity window, and a denied signoff with an expiry', () => {
    const validExpiry = '2026-12-01T00:00Z';
    for (const change of [
      { expiresAt: null },
      { expiresAt: 1796083200000 },
      { expiresAt: '2026-11-31T00:00Z' },
      { expiresAt: '2026-11-30T24:00Z' },
      { expiresAt: '2026-12-01T00:00:00+00:00' },
      { expiresAt: '2026-12-01T00:00:00Z\n' },
      { expiresAt: '2026-11-29T12:00Z' },
      { expiresAt: '2026-11-28T12:00Z' },
      { signedAt: '2026-02-29T00:00Z' },
      { status: 'PENDING' },
    ]) {
      const read = gatesReader({ text: gatesDoc({ technical: { ...approval, expiresAt: validExpiry, ...change } }) });
      assert.deepEqual(parse(now, read).reasons, [{ code: 'GATE_NOT_PASSED', gate: 'technical' }], JSON.stringify(change));
    }
  });
});
