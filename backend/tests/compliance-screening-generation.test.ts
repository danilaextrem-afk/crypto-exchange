import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ScreeningOutcome, KycSession } from '../src/compliance/providers.ts';
import { addUser, ALLOWED, deliver, makeWorld, readyUser, reasonsOf } from './compliance-support.ts';

const SPOT = 'live.trade_spot';
const approved = { status: 'APPROVED', level: 'L2', country: ALLOWED, ageVerified: true } as const;

test('fresh CLEAR from an earlier KYC session cannot grant access after new approval and screening outage', async (t) => {
  const w = makeWorld();
  t.after(() => w.db.close());
  const id = await readyUser(w);
  const oldRef = w.kycProvider.refOf(id);
  assert.deepEqual(reasonsOf(w, id, SPOT), []);
  await w.c.kyc.start(id, 'L2', null);
  assert.notEqual(w.kycProvider.refOf(id), oldRef);
  // Same manual-clock timestamp: age comparison alone cannot distinguish sessions.
  w.screeningProvider.failWith = new Error('screening unavailable');
  await deliver(w, id, approved);
  assert.equal(w.c.kyc.status(id), 'APPROVED');
  assert.ok(reasonsOf(w, id, SPOT).includes('SANCTIONS_NOT_SCREENED'));
  assert.equal(w.c.screening.get(id)?.kycProviderRef, oldRef);
  w.screeningProvider.failWith = null;
  assert.equal(await w.c.screening.rescreenDue(), 1);
  assert.equal(w.c.screening.get(id)?.kycProviderRef, w.kycProvider.refOf(id));
  assert.deepEqual(reasonsOf(w, id, SPOT), []);
  // Legacy records have no trustworthy provenance and must be re-screened.
  w.db.run('UPDATE compliance_screening SET kyc_provider_ref = NULL WHERE user_id = ?', id);
  assert.ok(reasonsOf(w, id, SPOT).includes('SANCTIONS_NOT_SCREENED'));
  assert.equal(await w.c.screening.rescreenDue(), 1);
  assert.deepEqual(reasonsOf(w, id, SPOT), []);
});

test('in-flight CLEAR cannot attach to a different approved KYC identity', async (t) => {
  const w = makeWorld();
  t.after(() => w.db.close());
  const id = await readyUser(w);
  let finish!: (value: ScreeningOutcome) => void;
  const normal = w.screeningProvider.screen.bind(w.screeningProvider);
  w.screeningProvider.screen = () => new Promise(resolve => { finish = resolve; });
  const old = w.c.screening.screenUser(id, 'PERIODIC');
  w.screeningProvider.screen = normal;
  await w.c.kyc.start(id, 'L2', null);
  w.screeningProvider.failWith = new Error('new screening unavailable');
  await deliver(w, id, approved);
  finish({ result: 'CLEAR', reference: 'old-response', listsVersion: 'old-lists', reasonCodes: [] });
  assert.equal(await old, 'NOT_SCREENED');
  assert.ok(reasonsOf(w, id, SPOT).includes('SANCTIONS_NOT_SCREENED'));
  assert.notEqual(w.c.screening.get(id)?.reference, 'old-response');
});

test('old match is not cleared or rebound by a new identity clearance', async (t) => {
  const w = makeWorld();
  t.after(() => w.db.close());
  const id = await readyUser(w);
  const ref = w.kycProvider.refOf(id);
  w.screeningProvider.results.set(ref, 'MATCH');
  assert.equal(await w.c.screening.screenUser(id, 'PERIODIC'), 'MATCH');
  await w.c.kyc.start(id, 'L2', null);
  await deliver(w, id, approved);
  assert.equal(w.c.screening.get(id)?.status, 'MATCH');
  assert.equal(w.c.screening.get(id)?.kycProviderRef, ref);
  assert.ok(reasonsOf(w, id, SPOT).includes('SANCTIONS_MATCH'));
});

test('concurrent KYC starts cannot replace the first committed verification reference', async (t) => {
  const w = makeWorld();
  t.after(() => w.db.close());
  const id = addUser(w.db, w.clock);
  const normal = w.kycProvider.startSession.bind(w.kycProvider);
  let release!: () => void;
  w.kycProvider.startSession = async (request): Promise<KycSession> => {
    const session = await normal(request);
    if (request.level === 'L1') await new Promise<void>(resolve => { release = resolve; });
    return session;
  };
  const slow = w.c.kyc.start(id, 'L1', null);
  const failure = assert.rejects(slow, { httpStatus: 409 });
  await w.c.kyc.start(id, 'L2', null);
  const committed = w.c.kyc.providerRefOf(id);
  release();
  await failure;
  assert.equal(w.c.kyc.providerRefOf(id), committed);
  assert.equal(w.c.kyc.get(id)?.requestedLevel, 'L2');
});
