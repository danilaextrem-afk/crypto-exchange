import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { readReleaseGates } from '../src/live-trading/gates.ts';
import { GATES_PATH, GATES_PUBLIC_KEY, gatesDoc, gatesReader, liveConfig, signGates } from './live-support.ts';

const authorityPath = '/virtual/live-authority.json';
const keys = generateKeyPairSync('ed25519');
const approvalKey = keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const now = Date.parse('2026-11-29T12:00:00Z');
const text = gatesDoc({}, 'mainnet');
const secondSignature = sign(null, Buffer.from(text, 'utf8'), keys.privateKey).toString('base64');

function check({
  authority = { publicKey: approvalKey, minimumSequence: 1 },
  signature = secondSignature,
  configured = true,
}: { authority?: Record<string, unknown> | null; signature?: string | null; configured?: boolean } = {}) {
  const config = liveConfig(null, {
    LIVE_VENUE_ENV: 'mainnet',
    LIVE_TRADING_ENABLED: 'false',
    ...(configured ? { LIVE_GATES_AUTHORITY_FILE: authorityPath } : {}),
  });
  const primary = gatesReader({ text });
  return readReleaseGates(config, now, () => true, (path) => {
    if (path === authorityPath) return authority === null ? null : JSON.stringify(authority);
    if (path === `${GATES_PATH}.approval.sig`) return signature;
    return primary(path);
  }).reasons;
}

test('mainnet policy requires an independent approving key and signature', () => {
  assert.deepEqual(check({ configured: false }), [{ code: 'GATES_AUTHORITY_INVALID' }]);
  assert.deepEqual(check({ authority: null }), [{ code: 'GATES_AUTHORITY_INVALID' }]);
  assert.deepEqual(check({ authority: { publicKey: GATES_PUBLIC_KEY, minimumSequence: 1 }, signature: signGates(text) }),
    [{ code: 'GATES_AUTHORITY_INVALID' }]);
  assert.deepEqual(check({ signature: null }), [{ code: 'GATES_APPROVAL_INVALID' }]);
  assert.deepEqual(check({ signature: signGates(text) }), [{ code: 'GATES_APPROVAL_INVALID' }]);
  assert.deepEqual(check(), []);
});

test('the external sequence floor applies even before a policy is observed in SQLite', () => {
  assert.deepEqual(check({ authority: { publicKey: approvalKey, minimumSequence: 2 } }),
    [{ code: 'GATES_SEQUENCE_BELOW_FLOOR' }]);
});
