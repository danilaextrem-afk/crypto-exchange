import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { EmergencyFreeze } from '../../src/custody/emergency-freeze.ts';
import { SpotLedger } from '../../src/exchange/spot-ledger.ts';
import { SPOT_WITHDRAWAL_RESERVE } from '../../src/exchange/spot-ledger.ts';
import { SandboxSpotWithdrawalDispatch } from '../../src/funding/sandbox-spot-withdrawal-dispatch.ts';
import type { OperationGate } from '../../src/custody/operation-gate.ts';
import { allowDestination, approve, gross, operationId, rules, wallet } from '../fixtures/spot-withdrawal-dispatch-child.ts';
import { clock, memoryDb, operator, quorumOf } from './support.ts';

const alice = operator('alice-admin', 'ADMIN');
const carol = operator('carol-control', 'CONTROL');
const dave = operator('dave-security', 'SECURITY');

function lab(directory: string, gate: OperationGate | null) {
  const made = SandboxSpotWithdrawalDispatch.createLab(join(directory, 'lab'), 2, () => 1, gate);
  const permit = { operationId, wallet, gross, asset: 'BTC', address: made.addresses.newAddress('BTC', 'recipient'), decision: 'ALLOW', expiresAtMs: 2000 };
  new SpotLedger(made.db).issueSandbox('seed', wallet, 'BTC', '1');
  allowDestination(made.dispatch, permit);
  approve(made.dispatch, permit);
  return { ...made, permit };
}

test('a freeze stops signing of an already admitted reserve, keeps the send right, and quorum release lets it continue', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'custody-freeze-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const time = clock();
  const freeze = new EmergencyFreeze(memoryDb(), time.now);
  freeze.initializeQuorum(quorumOf([alice, carol, dave]));
  const { db, dispatch, simulator, permit } = lab(directory, freeze);
  try {
    const ledger = new SpotLedger(db);
    assert.equal(dispatch.admit(wallet, permit, rules)?.status, 'HELD');
    const id = freeze.trigger({ scope: { kind: 'ASSET', asset: 'BTC' }, reason: 'hot wallet anomaly', by: { kind: 'SYSTEM', id: 'monitor:security' } });
    assert.equal(dispatch.send(operationId), 'HELD', 'frozen: nothing is signed or sent');
    assert.equal(simulator.lookup(operationId), null);
    assert.equal(ledger.balance({ accountId: SPOT_WITHDRAWAL_RESERVE, bucket: 'AVAILABLE' }, 'BTC'), gross, 'the reserve stays held');

    // A new withdrawal can not even reserve funds during the freeze.
    const second = { ...permit, operationId: 'offline-dispatch-second' };
    dispatch.recordApproval(second, 'offline-dispatch-operator-a');
    dispatch.recordReview(second, 'offline-dispatch-operator-b');
    assert.equal(dispatch.admit(wallet, second, rules), null);

    const request = freeze.requestRelease(id, alice.id, 600_000);
    freeze.submitApproval(request.requestId, alice.id, alice.signMessage(request.message));
    freeze.submitApproval(request.requestId, carol.id, carol.signMessage(request.message));
    assert.equal(dispatch.send(operationId), 'HELD', 'approvals alone do not release anything');
    freeze.release(request.requestId);
    assert.equal(dispatch.send(operationId), 'BROADCAST', 'the original send right survived the freeze');
    assert.ok(simulator.lookup(operationId));
  } finally { db.close(); simulator.close(); }
});

test('a freeze of another asset does not stop BTC; a gate that throws stops everything', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'custody-freeze-scope-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const freeze = new EmergencyFreeze(memoryDb(), clock().now);
  freeze.initializeQuorum(quorumOf([alice, carol, dave]));
  freeze.trigger({ scope: { kind: 'ASSET', asset: 'ETH' }, reason: 'eth reconciliation deficit', by: { kind: 'SYSTEM', id: 'monitor:recon' } });
  mkdirSync(join(directory, 'a'));
  mkdirSync(join(directory, 'b'));
  const open = lab(join(directory, 'a'), freeze);
  try {
    assert.equal(open.dispatch.admit(wallet, open.permit, rules)?.status, 'HELD');
    assert.equal(open.dispatch.send(operationId), 'BROADCAST');
  } finally { open.db.close(); open.simulator.close(); }

  const broken = lab(join(directory, 'b'), { blocks: () => { throw new Error('freeze store unreadable'); } });
  try {
    assert.equal(broken.dispatch.admit(wallet, broken.permit, rules), null);
    assert.equal(broken.dispatch.send(operationId), null);
    assert.equal(broken.simulator.lookup(operationId), null);
  } finally { broken.db.close(); broken.simulator.close(); }
});

test('with an uninitialized custody quorum the gate keeps the sandbox closed', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'custody-freeze-closed-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const closed = lab(directory, new EmergencyFreeze(memoryDb(), clock().now));
  try {
    assert.equal(closed.dispatch.admit(wallet, closed.permit, rules), null);
  } finally { closed.db.close(); closed.simulator.close(); }
});
