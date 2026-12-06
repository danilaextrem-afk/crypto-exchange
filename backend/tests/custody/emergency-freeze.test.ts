import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EmergencyFreeze, releaseMessage, replayFreezeEvents } from '../../src/custody/emergency-freeze.ts';
import { CustodyFrozenError, isBlocked } from '../../src/custody/operation-gate.ts';
import { clock, forgeEvent, memoryDb, operator, quorumOf } from './support.ts';

const alice = operator('alice-admin', 'ADMIN');
const bob = operator('bob-admin', 'ADMIN');
const carol = operator('carol-control', 'CONTROL');
const dave = operator('dave-security', 'SECURITY');
const all = [alice, bob, carol, dave];

function setup(minFreezeMs = 0) {
  const time = clock();
  const db = memoryDb();
  const freeze = new EmergencyFreeze(db, time.now);
  freeze.initializeQuorum(quorumOf(all, { minFreezeMs }));
  return { time, db, freeze };
}

function approve(freeze: EmergencyFreeze, freezeId: string, signers: typeof all, requester = signers[0]!) {
  const request = freeze.requestRelease(freezeId, requester.id, 600_000);
  for (const signer of signers) freeze.submitApproval(request.requestId, signer.id, signer.signMessage(request.message));
  return request;
}

test('a custody system without a release quorum is closed, not open', () => {
  const freeze = new EmergencyFreeze(memoryDb(), clock().now);
  assert.equal(freeze.blocks('WITHDRAWAL', {}), true);
  assert.equal(freeze.status().reason, 'release quorum is not initialized');
  const legacy = new EmergencyFreeze(memoryDb(), clock().now, { requireInitialized: false });
  assert.equal(legacy.blocks('WITHDRAWAL', {}), false);
});

test('one member freezes immediately; reads of the state need no second person', () => {
  const { freeze } = setup();
  assert.equal(freeze.blocks('WITHDRAWAL', { asset: 'BTC' }), false);
  const id = freeze.trigger({ scope: { kind: 'ALL' }, reason: 'suspected key compromise', by: { kind: 'MEMBER', id: alice.id } });
  for (const op of ['WITHDRAWAL', 'SIGNING', 'INTERNAL_TRANSFER'] as const) assert.equal(freeze.blocks(op, { asset: 'ETH' }), true);
  assert.equal(freeze.blocks('CREDIT', { asset: 'ETH' }), false, 'crediting confirmed deposits is not frozen by default');
  assert.throws(() => freeze.assertOpen('SIGNING', {}), CustodyFrozenError);
  // identical freeze is idempotent
  assert.equal(freeze.trigger({ scope: { kind: 'ALL' }, reason: 'again', by: { kind: 'SYSTEM', id: 'monitor:recon' } }), id);
  assert.equal(freeze.state().freezes.length, 1);
});

test('scopes: an asset freeze stops that asset, a wallet freeze that wallet, and missing context fails closed', () => {
  const { freeze } = setup();
  freeze.trigger({ scope: { kind: 'ASSET', asset: 'BTC' }, reason: 'btc reconciliation deficit', by: { kind: 'SYSTEM', id: 'monitor:recon' } });
  freeze.trigger({ scope: { kind: 'WALLET', walletId: 'hot-eth-1' }, reason: 'hot wallet anomaly', by: { kind: 'MEMBER', id: dave.id } });
  assert.equal(freeze.blocks('WITHDRAWAL', { asset: 'BTC', walletId: 'hot-btc-1' }), true);
  assert.equal(freeze.blocks('WITHDRAWAL', { asset: 'ETH', walletId: 'hot-eth-2' }), false);
  assert.equal(freeze.blocks('SIGNING', { asset: 'ETH', walletId: 'hot-eth-1' }), true);
  assert.equal(freeze.blocks('WITHDRAWAL', { asset: 'ETH' }), true, 'wallet unknown: blocked');
  assert.equal(freeze.blocks('WITHDRAWAL', {}), true);
});

test('ONE administrator can not lift a freeze: one valid signature, or two of the same role, is not enough', () => {
  const { freeze } = setup();
  const id = freeze.trigger({ scope: { kind: 'ALL' }, reason: 'emergency', by: { kind: 'MEMBER', id: alice.id } });
  const request = freeze.requestRelease(id, alice.id, 600_000);
  freeze.submitApproval(request.requestId, alice.id, alice.signMessage(request.message));
  assert.throws(() => freeze.release(request.requestId), /needs 2 approvals, has 1/);
  freeze.submitApproval(request.requestId, bob.id, bob.signMessage(request.message));
  assert.throws(() => freeze.release(request.requestId), /needs 2 distinct roles, has 1/, 'two ADMINs are still one role');
  assert.equal(freeze.blocks('WITHDRAWAL', {}), true);
  freeze.submitApproval(request.requestId, carol.id, carol.signMessage(request.message));
  freeze.release(request.requestId);
  assert.equal(freeze.blocks('WITHDRAWAL', {}), false);
  assert.equal(freeze.state().freezes.length, 0);
});

test('an approval needs the member\'s own key: a signature by someone else, or over other bytes, is refused', () => {
  const { freeze } = setup();
  const id = freeze.trigger({ scope: { kind: 'ALL' }, reason: 'emergency', by: { kind: 'MEMBER', id: alice.id } });
  const request = freeze.requestRelease(id, alice.id, 600_000);
  assert.throws(() => freeze.submitApproval(request.requestId, carol.id, alice.signMessage(request.message)), /signature does not verify/);
  assert.throws(() => freeze.submitApproval(request.requestId, carol.id, carol.signMessage(request.message + 'x')), /signature does not verify/);
  assert.throws(() => freeze.submitApproval(request.requestId, 'mallory-outsider', carol.signMessage(request.message)), /not a quorum member/);
  assert.throws(() => freeze.submitApproval(request.requestId, carol.id, 'AAAA'), /signature does not verify/);
});

test('the cooling-off period holds even with a full quorum', () => {
  const { freeze, time } = setup(3_600_000);
  const id = freeze.trigger({ scope: { kind: 'ALL' }, reason: 'emergency', by: { kind: 'MEMBER', id: alice.id } });
  const request = approve(freeze, id, [alice, carol]);
  assert.throws(() => freeze.release(request.requestId), /cooling-off period has not passed/);
  time.advance(3_600_001 - 0);
  assert.throws(() => freeze.release(request.requestId), /expired/, 'a request that outlived its validity can not be used');
  const fresh = approve(freeze, id, [alice, carol]);
  freeze.release(fresh.requestId);
  assert.equal(freeze.blocks('WITHDRAWAL', {}), false);
});

test('approvals bind to one freeze and one request: they can not release another freeze or be replayed later', () => {
  const { freeze } = setup();
  const first = freeze.trigger({ scope: { kind: 'ASSET', asset: 'BTC' }, reason: 'btc anomaly', by: { kind: 'MEMBER', id: alice.id } });
  const second = freeze.trigger({ scope: { kind: 'ASSET', asset: 'ETH' }, reason: 'eth anomaly', by: { kind: 'MEMBER', id: alice.id } });
  const request = approve(freeze, first, [alice, carol]);
  freeze.release(request.requestId);
  assert.equal(freeze.blocks('WITHDRAWAL', { asset: 'BTC' }), false);
  assert.equal(freeze.blocks('WITHDRAWAL', { asset: 'ETH' }), true);
  // Replaying the BTC approvals against the ETH freeze: a new request has a new id, so old signatures do not verify.
  const other = freeze.requestRelease(second, alice.id, 600_000);
  const stale = alice.signMessage(releaseMessage(first, request.requestId, request.expiresAtMs, freeze.state().quorumDigest!));
  assert.throws(() => freeze.submitApproval(other.requestId, alice.id, stale), /signature does not verify/);
});

test('rows written straight into the database can not release a freeze: the replay re-verifies everything', () => {
  const { freeze, db, time } = setup();
  const id = freeze.trigger({ scope: { kind: 'ALL' }, reason: 'emergency', by: { kind: 'MEMBER', id: alice.id } });
  const request = freeze.requestRelease(id, alice.id, 600_000);
  // An attacker with write access to the log forges approvals and a release with a perfectly valid hash chain.
  forgeEvent(db, 'RELEASE_APPROVAL', { requestId: request.requestId, memberId: carol.id, signature: alice.signMessage(request.message) }, time.now());
  forgeEvent(db, 'RELEASE_APPROVAL', { requestId: request.requestId, memberId: alice.id, signature: alice.signMessage(request.message) }, time.now());
  forgeEvent(db, 'RELEASE', { requestId: request.requestId }, time.now());
  forgeEvent(db, 'RELEASE', { requestId: 'f'.repeat(64) }, time.now());
  const state = freeze.state();
  assert.equal(state.chainOk, true);
  assert.equal(state.freezes.length, 1, 'still frozen');
  assert.equal(freeze.blocks('WITHDRAWAL', {}), true);
  assert.ok(state.ignored.length >= 3, 'the forged rows are visible as ignored events for the monitor');
  assert.ok(state.ignored.some((i) => i.reason === 'signature does not verify'));
  assert.ok(state.ignored.some((i) => i.kind === 'RELEASE'));
});

test('tampering with the chain blocks everything: edits and deletions are refused, and a rewritten history is detected', () => {
  const { freeze, db } = setup();
  freeze.trigger({ scope: { kind: 'ASSET', asset: 'BTC' }, reason: 'btc anomaly', by: { kind: 'MEMBER', id: alice.id } });
  assert.throws(() => db.run("UPDATE custody_freeze_events SET kind = 'X'"), /append-only/);
  assert.throws(() => db.run('DELETE FROM custody_freeze_events'), /append-only/);
  // An attacker who drops the triggers and rewrites history is caught by the hash chain.
  db.exec('DROP TRIGGER custody_freeze_events_no_update');
  db.exec('DROP TRIGGER custody_freeze_events_no_delete');
  db.run("UPDATE custody_freeze_events SET payload = replace(payload, 'BTC', 'XRP') WHERE kind = 'FREEZE'");
  const state = freeze.state();
  assert.equal(state.chainOk, false);
  assert.match(state.chainError ?? '', /hash does not match content/);
  assert.equal(freeze.blocks('WITHDRAWAL', { asset: 'ETH' }), true, 'broken log: even unrelated assets are blocked');
  assert.equal(freeze.status().frozen, true);
  assert.throws(() => freeze.trigger({ scope: { kind: 'ALL' }, reason: 'another freeze', by: { kind: 'MEMBER', id: alice.id } }), /broken/);
});

test('pure replay: reordered or truncated-in-the-middle logs are rejected', () => {
  const { freeze } = setup();
  freeze.trigger({ scope: { kind: 'ASSET', asset: 'BTC' }, reason: 'btc anomaly', by: { kind: 'MEMBER', id: alice.id } });
  freeze.trigger({ scope: { kind: 'ASSET', asset: 'ETH' }, reason: 'eth anomaly', by: { kind: 'MEMBER', id: alice.id } });
  const events = freeze.events();
  assert.equal(replayFreezeEvents(events).chainOk, true);
  assert.equal(replayFreezeEvents([events[0]!, events[2]!, events[1]!]).chainOk, false);
  assert.equal(replayFreezeEvents([events[0]!, events[2]!]).chainOk, false);
  assert.equal(replayFreezeEvents(events.slice(1)).chainOk, false);
});

test('a quorum that one person could satisfy alone is never accepted: duplicate keys, one role, threshold 1, too few members', () => {
  const clone = { ...bob, id: 'bob-clone', role: 'CONTROL' };
  const fresh = () => new EmergencyFreeze(memoryDb(), clock().now);
  assert.throws(() => fresh().initializeQuorum(quorumOf([alice, bob, clone])), /invalid quorum configuration/, 'same key under two names');
  assert.throws(() => fresh().initializeQuorum(quorumOf([alice, bob, operator('zed-admin', 'ADMIN')])), /invalid quorum configuration/, 'one role only');
  assert.throws(() => fresh().initializeQuorum(quorumOf(all, { threshold: 1 })), /invalid quorum configuration/);
  assert.throws(() => fresh().initializeQuorum(quorumOf(all, { minRoles: 1 })), /invalid quorum configuration/);
  assert.throws(() => fresh().initializeQuorum(quorumOf([alice, carol])), /invalid quorum configuration/, 'fewer than three members');
  assert.throws(() => fresh().initializeQuorum({ ...quorumOf(all), threshold: 2.5 }), /invalid quorum configuration/);
  const once = fresh();
  once.initializeQuorum(quorumOf(all));
  assert.throws(() => once.initializeQuorum(quorumOf(all)), /already initialized/, 'a second init can not replace the quorum');
});

test('the quorum can not be hijacked: duplicate keys, too few roles and unsigned rotations are refused', () => {
  const { freeze } = setup();
  const mallory = operator('mallory-intruder', 'SECURITY');
  const next = quorumOf([alice, bob, carol, mallory]);
  assert.throws(() => freeze.rotateQuorum(next, []), /needs 2 approvals, has 0/);
  const message = freeze.rotationMessage(next);
  assert.throws(() => freeze.rotateQuorum(next, [{ memberId: alice.id, signature: alice.signMessage(message) }, { memberId: bob.id, signature: bob.signMessage(message) }]), /needs 2 distinct roles/);
  freeze.rotateQuorum(next, [{ memberId: alice.id, signature: alice.signMessage(message) }, { memberId: dave.id, signature: dave.signMessage(message) }]);
  assert.ok(freeze.state().quorum?.members.some((m) => m.id === mallory.id));
  // dave was replaced: his old key no longer counts and he can not trigger as a member
  assert.throws(() => freeze.trigger({ scope: { kind: 'ALL' }, reason: 'emergency', by: { kind: 'MEMBER', id: dave.id } }), /not a quorum member/);
});

test('pending release requests die when the quorum rotates', () => {
  const { freeze } = setup();
  const id = freeze.trigger({ scope: { kind: 'ALL' }, reason: 'emergency', by: { kind: 'MEMBER', id: alice.id } });
  const request = freeze.requestRelease(id, alice.id, 600_000);
  freeze.submitApproval(request.requestId, alice.id, alice.signMessage(request.message));
  const erin = operator('erin-control', 'CONTROL');
  const next = quorumOf([alice, bob, carol, dave, erin]);
  const message = freeze.rotationMessage(next);
  freeze.rotateQuorum(next, [{ memberId: alice.id, signature: alice.signMessage(message) }, { memberId: carol.id, signature: carol.signMessage(message) }]);
  assert.throws(() => freeze.submitApproval(request.requestId, carol.id, carol.signMessage(request.message)), /earlier quorum/);
  assert.throws(() => freeze.release(request.requestId), /earlier quorum/);
});

test('the freeze gate fails closed when the gate itself fails', () => {
  assert.equal(isBlocked(null, 'WITHDRAWAL', {}), false);
  assert.equal(isBlocked({ blocks: () => { throw new Error('boom'); } }, 'WITHDRAWAL', {}), true);
  assert.equal(isBlocked({ blocks: () => false }, 'WITHDRAWAL', {}), false);
});

test('invalid freezes are never written: bad scope, bad reason, bad operations', () => {
  const { freeze } = setup();
  assert.throws(() => freeze.trigger({ scope: { kind: 'ASSET', asset: 'btc' }, reason: 'bad asset', by: { kind: 'SYSTEM', id: 'monitor:recon' } }), /invalid freeze/);
  assert.throws(() => freeze.trigger({ scope: { kind: 'ALL' }, reason: '<script>', by: { kind: 'SYSTEM', id: 'monitor:recon' } }), /invalid freeze/);
  assert.throws(() => freeze.trigger({ scope: { kind: 'ALL' }, reason: 'fine reason', by: { kind: 'SYSTEM', id: 'monitor:recon' }, operations: [] }), /invalid operations/);
  assert.equal(freeze.state().freezes.length, 0);
});
