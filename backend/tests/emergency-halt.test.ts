import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  EmergencyHalt,
  EmergencyHaltError,
  SCOPES,
  type Actor,
  type HaltConfig,
  type HaltEvent,
  type HaltSnapshot,
  type Scope,
} from '../src/safety/emergency-halt.ts';

const SEC: Actor = { id: 'sec-1', role: 'SECURITY' };
const RISK: Actor = { id: 'risk-1', role: 'RISK' };
const OPS: Actor = { id: 'ops-1', role: 'OPERATOR' };
const ADMIN_A: Actor = { id: 'admin-a', role: 'ADMIN' };
const ADMIN_B: Actor = { id: 'admin-b', role: 'ADMIN' };
const SYSTEM: Actor = { id: 'system', role: 'SYSTEM' };

const MIN = 60_000;

function setup(overrides: Partial<HaltConfig> = {}) {
  let now = 1_000_000;
  const events: HaltEvent[] = [];
  const config: HaltConfig = { releaseQuorum: 2, releaseRoles: 2, minHaltMs: 10 * MIN, releaseTtlMs: 30 * MIN, clock: () => now, onEvent: (e) => events.push(e), ...overrides };
  return { halt: new EmergencyHalt(config), config, events, advance: (ms: number) => (now += ms), now: () => now };
}

const code = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    return e instanceof EmergencyHaltError ? e.code : `OTHER:${String(e)}`;
  }
  return undefined;
};

describe('configuration', () => {
  it('refuses a policy that one person could satisfy', () => {
    const base = setup().config;
    for (const bad of [{ releaseQuorum: 1 }, { releaseRoles: 1 }, { releaseQuorum: 2, releaseRoles: 3 }, { releaseQuorum: 2.5 }, { releaseTtlMs: 0 }, { minHaltMs: -1 }]) {
      assert.equal(code(() => new EmergencyHalt({ ...base, ...bad })), 'INVALID_INPUT', JSON.stringify(bad));
    }
  });
});

describe('stopping', () => {
  it('starts open, and one authorised actor halts any scopes at once', () => {
    const { halt, events } = setup();
    for (const s of SCOPES) assert.equal(halt.isOpen(s), true);
    halt.halt(OPS, ['PAYOUTS', 'DEPOSITS'], 'suspected key compromise');
    assert.equal(halt.isOpen('PAYOUTS'), false);
    assert.equal(halt.isOpen('DEPOSITS'), false);
    assert.equal(halt.isOpen('TRADING'), true);
    assert.deepEqual(events.map((e) => e.type), ['HALTED', 'HALTED']);
  });

  it('lets the automatic trigger halt, and every role including admin', () => {
    for (const actor of [SYSTEM, SEC, RISK, OPS, ADMIN_A]) {
      const { halt } = setup();
      halt.halt(actor, ['TRADING'], 'reconciliation mismatch');
      assert.equal(halt.isOpen('TRADING'), false, actor.role);
    }
  });

  it('assertOpen throws HALTED with the scope, and passes for an open scope', () => {
    const { halt } = setup();
    halt.assertOpen('TRADING');
    halt.halt(SEC, ['TRADING'], 'incident 42');
    assert.throws(() => halt.assertOpen('TRADING'), (e: unknown) => e instanceof EmergencyHaltError && e.code === 'HALTED' && e.scope === 'TRADING');
  });

  it('is idempotent and keeps the original engager and episode', () => {
    const { halt, events } = setup();
    halt.halt(SEC, ['PAYOUTS'], 'first');
    halt.halt(RISK, ['PAYOUTS'], 'second');
    assert.equal(halt.state('PAYOUTS').engagedBy, 'sec-1');
    assert.equal(halt.state('PAYOUTS').episode, 1);
    assert.equal(events.length, 1);
  });

  it('rejects unknown scopes, empty or unsafe reasons, and malformed actors', () => {
    const { halt } = setup();
    assert.equal(code(() => halt.halt(SEC, ['NOPE' as Scope], 'valid reason')), 'INVALID_INPUT');
    assert.equal(code(() => halt.halt(SEC, [], 'valid reason')), 'INVALID_INPUT');
    assert.equal(code(() => halt.halt(SEC, ['TRADING'], 'x')), 'INVALID_INPUT');
    assert.equal(code(() => halt.halt(SEC, ['TRADING'], 'bad <script> text')), 'INVALID_INPUT');
    assert.equal(code(() => halt.halt({ id: '', role: 'SECURITY' }, ['TRADING'], 'valid reason')), 'NOT_AUTHORISED');
    assert.equal(code(() => halt.halt({ id: 'a b', role: 'SECURITY' }, ['TRADING'], 'valid reason')), 'NOT_AUTHORISED');
    assert.equal(code(() => halt.halt({ id: 'x', role: 'GUEST' as never }, ['TRADING'], 'valid reason')), 'NOT_AUTHORISED');
    assert.equal(code(() => halt.halt(null as never, ['TRADING'], 'valid reason')), 'NOT_AUTHORISED');
    assert.equal(halt.isOpen('TRADING'), true);
  });

  it('fails closed for an unknown scope', () => {
    const { halt } = setup();
    assert.equal(halt.isOpen('NOPE' as Scope), false);
    assert.equal(code(() => halt.assertOpen('NOPE' as Scope)), 'HALTED');
  });
});

describe('restarting needs independent people', () => {
  const engaged = () => {
    const ctx = setup();
    ctx.halt.halt(SEC, ['PAYOUTS'], 'suspected key compromise');
    return ctx;
  };

  it('completes with two distinct approvers of two distinct roles after the minimum halt time', () => {
    const { halt, advance, events } = engaged();
    advance(10 * MIN);
    halt.requestRelease(RISK, 'PAYOUTS');
    assert.equal(halt.isOpen('PAYOUTS'), false);
    assert.equal(halt.approveRelease(OPS, 'PAYOUTS'), true);
    assert.equal(halt.isOpen('PAYOUTS'), true);
    assert.deepEqual(events.map((e) => e.type), ['HALTED', 'RELEASE_REQUESTED', 'RELEASE_APPROVED', 'RELEASED']);
    const released = events.at(-1);
    assert.deepEqual(released?.type === 'RELEASED' ? released.approvedBy : [], ['risk-1', 'ops-1']);
  });

  it('refuses a release before the minimum halt time', () => {
    const { halt, advance } = engaged();
    advance(10 * MIN - 1);
    assert.equal(code(() => halt.requestRelease(RISK, 'PAYOUTS')), 'TOO_EARLY');
    advance(1);
    halt.requestRelease(RISK, 'PAYOUTS');
  });

  it('the actor who halted can neither request nor approve a release', () => {
    const { halt, advance } = engaged();
    advance(10 * MIN);
    assert.equal(code(() => halt.requestRelease(SEC, 'PAYOUTS')), 'SELF_RELEASE');
    halt.requestRelease(RISK, 'PAYOUTS');
    assert.equal(code(() => halt.approveRelease(SEC, 'PAYOUTS')), 'SELF_RELEASE');
    assert.equal(halt.isOpen('PAYOUTS'), false);
  });

  it('one administrator cannot lift a halt alone, with one account or two (same role)', () => {
    const { halt, advance } = engaged();
    advance(10 * MIN);
    halt.requestRelease(ADMIN_A, 'PAYOUTS');
    assert.equal(halt.approveRelease(ADMIN_A, 'PAYOUTS'), false); // same account again
    assert.equal(halt.approveRelease(ADMIN_B, 'PAYOUTS'), false); // second admin account, still one role
    assert.equal(halt.isOpen('PAYOUTS'), false);
    assert.equal(halt.approveRelease(RISK, 'PAYOUTS'), true); // a different role completes it
    assert.equal(halt.isOpen('PAYOUTS'), true);
  });

  it('the automatic trigger can halt but never takes part in a release', () => {
    const { halt, advance } = setup();
    halt.halt(SYSTEM, ['TRADING'], 'reconciliation mismatch');
    advance(10 * MIN);
    assert.equal(code(() => halt.requestRelease(SYSTEM, 'TRADING')), 'NOT_AUTHORISED');
    halt.requestRelease(RISK, 'TRADING');
    assert.equal(code(() => halt.approveRelease(SYSTEM, 'TRADING')), 'NOT_AUTHORISED');
  });

  it('repeated approval by the same actor does not count twice', () => {
    const { halt, advance } = engaged();
    advance(10 * MIN);
    halt.requestRelease(RISK, 'PAYOUTS');
    assert.equal(halt.approveRelease(RISK, 'PAYOUTS'), false);
    assert.equal(halt.approveRelease(RISK, 'PAYOUTS'), false);
    assert.equal(halt.state('PAYOUTS').release?.approvals.length, 1);
    assert.equal(halt.isOpen('PAYOUTS'), false);
  });

  it('a larger quorum is honoured', () => {
    const ctx = setup({ releaseQuorum: 3, releaseRoles: 3 });
    ctx.halt.halt(SEC, ['PAYOUTS'], 'incident 7');
    ctx.advance(10 * MIN);
    ctx.halt.requestRelease(RISK, 'PAYOUTS');
    assert.equal(ctx.halt.approveRelease(OPS, 'PAYOUTS'), false);
    assert.equal(ctx.halt.isOpen('PAYOUTS'), false);
    assert.equal(ctx.halt.approveRelease(ADMIN_A, 'PAYOUTS'), true);
  });

  it('needs the full quorum even when the role requirement is already met', () => {
    const ctx = setup({ releaseQuorum: 3, releaseRoles: 2 });
    ctx.halt.halt(SEC, ['PAYOUTS'], 'incident 8');
    ctx.advance(10 * MIN);
    ctx.halt.requestRelease(RISK, 'PAYOUTS');
    assert.equal(ctx.halt.approveRelease(OPS, 'PAYOUTS'), false); // two people, two roles, quorum is 3
    assert.equal(ctx.halt.isOpen('PAYOUTS'), false);
    assert.equal(ctx.halt.approveRelease(ADMIN_A, 'PAYOUTS'), true);
  });

  it('a stale request lapses and cannot be completed late', () => {
    const { halt, advance } = engaged();
    advance(10 * MIN);
    halt.requestRelease(RISK, 'PAYOUTS');
    advance(30 * MIN + 1);
    assert.equal(code(() => halt.approveRelease(OPS, 'PAYOUTS')), 'RELEASE_EXPIRED');
    assert.equal(halt.isOpen('PAYOUTS'), false);
    assert.equal(halt.state('PAYOUTS').release, null);
    halt.requestRelease(RISK, 'PAYOUTS'); // a fresh attempt is allowed
  });

  it('refuses a second request while one is pending, and allows one after it lapsed', () => {
    const { halt, advance } = engaged();
    advance(10 * MIN);
    halt.requestRelease(RISK, 'PAYOUTS');
    assert.equal(code(() => halt.requestRelease(OPS, 'PAYOUTS')), 'RELEASE_ALREADY_REQUESTED');
    advance(30 * MIN + 1);
    halt.requestRelease(OPS, 'PAYOUTS');
    assert.equal(halt.state('PAYOUTS').release?.requestedBy, 'ops-1');
  });

  it('any authorised actor can cancel a pending release', () => {
    const { halt, advance, events } = engaged();
    advance(10 * MIN);
    halt.requestRelease(RISK, 'PAYOUTS');
    halt.cancelRelease(SYSTEM, 'PAYOUTS');
    assert.equal(halt.state('PAYOUTS').release, null);
    assert.equal(code(() => halt.approveRelease(OPS, 'PAYOUTS')), 'NO_RELEASE_REQUEST');
    assert.equal(code(() => halt.cancelRelease(SYSTEM, 'PAYOUTS')), 'NO_RELEASE_REQUEST');
    assert.equal(events.at(-1)?.type, 'RELEASE_CANCELLED');
  });

  it('rejects requests and approvals for a scope that is not halted, and unknown scopes', () => {
    const { halt } = setup();
    assert.equal(code(() => halt.requestRelease(RISK, 'TRADING')), 'NOT_HALTED');
    assert.equal(code(() => halt.approveRelease(RISK, 'TRADING')), 'NOT_HALTED');
    assert.equal(code(() => halt.requestRelease(RISK, 'NOPE' as Scope)), 'INVALID_INPUT');
  });

  it('a new halt cancels earlier approvals: they cannot release the next episode', () => {
    const { halt, advance } = engaged();
    advance(10 * MIN);
    halt.requestRelease(RISK, 'PAYOUTS');
    halt.approveRelease(OPS, 'PAYOUTS'); // released, episode 1
    assert.equal(halt.isOpen('PAYOUTS'), true);
    halt.halt(SEC, ['PAYOUTS'], 'second incident');
    assert.equal(halt.state('PAYOUTS').episode, 2);
    assert.equal(halt.state('PAYOUTS').release, null);
    assert.equal(code(() => halt.approveRelease(ADMIN_A, 'PAYOUTS')), 'NO_RELEASE_REQUEST');
    assert.equal(halt.isOpen('PAYOUTS'), false);
  });

  it('releases one scope without touching the others', () => {
    const { halt, advance } = setup();
    halt.halt(SEC, ['PAYOUTS', 'DEPOSITS', 'TRADING'], 'major incident');
    advance(10 * MIN);
    halt.requestRelease(RISK, 'TRADING');
    halt.approveRelease(OPS, 'TRADING');
    assert.equal(halt.isOpen('TRADING'), true);
    assert.equal(halt.isOpen('PAYOUTS'), false);
    assert.equal(halt.isOpen('DEPOSITS'), false);
  });
});

describe('persistence', () => {
  it('a snapshot restores the same state and sequence', () => {
    const { halt, config, advance } = setup();
    halt.halt(SEC, ['PAYOUTS'], 'incident 1');
    advance(10 * MIN);
    halt.requestRelease(RISK, 'PAYOUTS');
    const snap = halt.snapshot();
    const restored = new EmergencyHalt(config, snap, { minSeq: snap.seq });
    assert.equal(restored.isOpen('PAYOUTS'), false);
    assert.equal(restored.snapshot().seq, snap.seq);
    assert.equal(restored.approveRelease(OPS, 'PAYOUTS'), true);
  });

  it('the snapshot is a copy: editing it does not reopen the live halt', () => {
    const { halt } = setup();
    halt.halt(SEC, ['PAYOUTS'], 'incident 1');
    const snap = halt.snapshot() as { scopes: { PAYOUTS: { halted: boolean } } };
    snap.scopes.PAYOUTS.halted = false;
    assert.equal(halt.isOpen('PAYOUTS'), false);
  });

  it('an unreadable or older snapshot starts everything halted, never open', () => {
    const { halt, config } = setup();
    halt.halt(SEC, ['PAYOUTS'], 'incident 1');
    const good = halt.snapshot();
    const allHalted = (h: EmergencyHalt): boolean => SCOPES.every((s) => !h.isOpen(s));
    const broken: unknown[] = [
      { ...good, version: 2 },
      { ...good, seq: -1 },
      { ...good, seq: 'x' },
      { ...good, scopes: { ...good.scopes, TRADING: undefined } },
      { ...good, scopes: { ...good.scopes, PAYOUTS: { ...good.scopes.PAYOUTS, halted: 'no' } } },
      { ...good, scopes: { ...good.scopes, PAYOUTS: { ...good.scopes.PAYOUTS, engagedBy: null } } },
      null,
    ];
    for (const snap of broken) assert.equal(allHalted(new EmergencyHalt(config, snap as HaltSnapshot)), true, JSON.stringify(snap));
    // A rollback to an older sequence, for example a restored backup, is refused the same way.
    halt.halt(SEC, ['TRADING'], 'incident 2');
    assert.equal(allHalted(new EmergencyHalt(config, good, { minSeq: halt.snapshot().seq })), true);
  });
});
