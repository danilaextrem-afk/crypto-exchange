/**
 * Re-audit of what was added after commit 94af19e: regression tests for the findings (see docs/security/VULNERABILITY-REPORT.md,
 * ids RA-1 …). Each test failed on the code before the fix.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { AppError } from '../src/common/errors.ts';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import { base32Decode, hotp, totpStep } from '../src/security/totp.ts';
import { KycService } from '../src/compliance/kyc-service.ts';
import type { KycProvider } from '../src/compliance/providers.ts';
import type { Stack, TestUser } from './e2e-support.ts';
import { http, json, jsonPost, register, startStack, waitLive } from './e2e-support.ts';
import { InMemoryTestKycProvider } from './compliance-test-providers.ts';
import { addUser, makeWorld } from './compliance-support.ts';
import { SoftAuthenticator } from './webauthn-authenticator.ts';

let bybit: FakeBybitServer;
let stack: Stack;
before(async () => {
  bybit = new FakeBybitServer({ deltaIntervalMs: 100 });
  stack = await startStack(await bybit.start(), { LOGIN_MAX_FAILURES: '50' });
  await waitLive(stack);
});
after(async () => {
  await stack.app.stop();
  await bybit.stop();
});

const login = async (user: TestUser): Promise<Record<string, string>> => {
  const res = await http(stack, '/v1/auth/login', jsonPost({ email: user.email, password: user.password }));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return { authorization: `Bearer ${res.body.data.session.token as string}` };
};
const alive = async (auth: Record<string, string>) => (await http(stack, '/v1/me', { headers: auth })).status === 200;

describe('RA-1: changing the second factor or removing a passkey ends the account\'s OTHER sessions', () => {
  it('enabling two-factor sign-in keeps the current session and revokes the others', async () => {
    const user = await register(stack);
    const other = await login(user);
    assert.ok(await alive(other));
    const setup = await http(stack, '/v1/me/mfa/setup', jsonPost({ password: user.password }, user.auth));
    const secret = setup.body.data.secret as string;
    const enabled = await http(stack, '/v1/me/mfa/enable', jsonPost({ code: hotp(base32Decode(secret), totpStep(Date.now()) - 1) }, user.auth));
    assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
    assert.ok(await alive(user.auth), 'the device that made the change stays signed in');
    assert.equal(await alive(other), false, 'another device is signed out');
  });

  it('disabling it does the same', async () => {
    const user = await register(stack);
    const setup = await http(stack, '/v1/me/mfa/setup', jsonPost({ password: user.password }, user.auth));
    const secret = setup.body.data.secret as string;
    await http(stack, '/v1/me/mfa/enable', jsonPost({ code: hotp(base32Decode(secret), totpStep(Date.now()) - 1) }, user.auth));
    // A new sign-in now needs the code.
    const first = await http(stack, '/v1/auth/login', jsonPost({ email: user.email, password: user.password }));
    const done = await http(stack, '/v1/auth/mfa', jsonPost({ challenge: first.body.error.details.challenge, code: hotp(base32Decode(secret), totpStep(Date.now())) }));
    assert.equal(done.status, 200, JSON.stringify(done.body));
    const other = { authorization: `Bearer ${done.body.data.session.token as string}` };
    assert.ok(await alive(other));
    const off = await http(stack, '/v1/me/mfa/disable', jsonPost({ password: user.password, code: hotp(base32Decode(secret), totpStep(Date.now()) + 1) }, user.auth));
    assert.equal(off.status, 200, JSON.stringify(off.body));
    assert.ok(await alive(user.auth));
    assert.equal(await alive(other), false);
  });

  it('removing a passkey does the same', async () => {
    const user = await register(stack);
    const authenticator = new SoftAuthenticator();
    const opts = (await http(stack, '/v1/me/passkeys/options', jsonPost({ password: user.password }, user.auth))).body.data;
    const added = await http(stack, '/v1/me/passkeys', jsonPost(authenticator.create(opts), user.auth));
    assert.equal(added.status, 201, JSON.stringify(added.body));
    const other = await login(user);
    assert.ok(await alive(other));
    const removed = await http(stack, `/v1/me/passkeys/${added.body.data.passkey.id as string}`, json('DELETE', { password: user.password }, user.auth));
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.ok(await alive(user.auth));
    assert.equal(await alive(other), false);
  });

  it('changing the password already did (control): the other session is gone, the current one stays', async () => {
    const user = await register(stack);
    const other = await login(user);
    const res = await http(stack, '/v1/me/password', jsonPost({ currentPassword: user.password, newPassword: 'brand-new-pass-91' }, user.auth));
    assert.equal(res.status, 200);
    assert.ok(await alive(user.auth));
    assert.equal(await alive(other), false);
  });
});

describe('RA-2: the verification link the provider returns is checked before the client gets it', () => {
  function worldWith(redirectUrl: string | null) {
    const w = makeWorld();
    const base = new InMemoryTestKycProvider();
    const provider: KycProvider = { name: base.name, kind: base.kind, startSession: async (r) => ({ ...(await base.startSession(r)), redirectUrl }), parseWebhook: (raw, headers) => base.parseWebhook(raw, headers) };
    const kyc = new KycService({ db: w.db, clock: w.clock, audit: (e: never, c: never) => w.audit.record(e, c), newId: () => 'abcdefgh1234', ipHash: (ip: string) => w.secrets.ipHash(ip), config: w.c.config } as never, provider);
    return { w, kyc };
  }

  for (const bad of ['javascript:alert(1)', 'data:text/html,<script>1</script>', 'http://kyc.example.invalid/x', '//evil.example/x', 'https://user:pass@kyc.example.invalid/x', 'https://kyc.example.invalid/\r\nSet-Cookie: x=1', 'https://kyc.example.invalid/' + 'a'.repeat(3000), 'ftp://x.example/', 'https:///nohost', '  https://kyc.example.invalid/x']) {
    it(`refuses ${JSON.stringify(bad.slice(0, 40))}`, async () => {
      const { w, kyc } = worldWith(bad);
      const userId = addUser(w.db, w.clock);
      await assert.rejects(kyc.start(userId, 'L1', null), (e: unknown) => e instanceof AppError && e.httpStatus === 503);
      assert.equal(w.db.get('SELECT 1 AS x FROM compliance_kyc WHERE user_id = ?', userId), undefined, 'nothing stored for a refused session');
    });
  }

  it('passes a plain https link and null (a provider that needs no page)', async () => {
    for (const ok of ['https://kyc.example.invalid/session/abc?x=1', null]) {
      const { w, kyc } = worldWith(ok);
      const userId = addUser(w.db, w.clock);
      assert.equal((await kyc.start(userId, 'L1', null)).redirectUrl, ok);
    }
  });
});

describe('RA-3: the account name is stored as plain text without control or bidirectional characters', () => {
  it('registration and PATCH /v1/me strip them (markup stays plain text); staff lists show the clean name', async () => {
    const dirty = 'Eve‮\u0000​<b>x</b>⁦ Z';
    const user = await register(stack, { displayName: dirty });
    const me = await http(stack, '/v1/me', { headers: user.auth });
    assert.equal(me.body.data.user.displayName, 'Eve<b>x</b> Z');
    const patched = await http(stack, '/v1/me', json('PATCH', { displayName: '‮evil\u0007name' }, user.auth));
    assert.equal(patched.body.data.user.displayName, 'evilname');
    const empty = await http(stack, '/v1/me', json('PATCH', { displayName: '​‮' }, user.auth));
    assert.equal(empty.status, 400, 'a name that is only invisible characters is empty');
  });
});
