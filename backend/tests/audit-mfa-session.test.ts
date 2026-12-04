/**
 * Security audit SA-05 (regression pin): a session created BEFORE the second factor was switched on (for example a stolen
 * password-only session) must die when two-factor sign-in is enabled, and sessions made under it must die when it is
 * switched off. The admin gate trusts "this account has 2FA", so this is what keeps a pre-2FA session out of the panel.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import { base32Decode, hotp, totpStep } from '../src/security/totp.ts';
import type { Stack } from './e2e-support.ts';
import { http, jsonPost, register, startStack } from './e2e-support.ts';

describe('sessions across a change of the second factor', () => {
  let bybit: FakeBybitServer;
  let stack: Stack;
  before(async () => {
    bybit = new FakeBybitServer({ deltaIntervalMs: 200 });
    stack = await startStack(await bybit.start());
  });
  after(async () => {
    await stack.app.stop();
    await bybit.stop();
  });
  const code = (secret: string, offset = 0) => hotp(base32Decode(secret), totpStep(Date.now()) + offset);
  const alive = async (token: string) => (await http(stack, '/v1/me/mfa', { headers: { authorization: `Bearer ${token}` } })).status === 200;

  it('enabling 2FA ends every other session; disabling it ends the sessions made while it was on', async () => {
    const user = await register(stack); // session A
    const other = await http(stack, '/v1/auth/login', jsonPost({ email: user.email, password: user.password }));
    const stolen = other.body.data.session.token as string; // session B, password only
    assert.equal(await alive(user.token), true);
    assert.equal(await alive(stolen), true);

    const setup = await http(stack, '/v1/me/mfa/setup', jsonPost({ password: user.password }, user.auth));
    const secret = setup.body.data.secret as string;
    const enabled = await http(stack, '/v1/me/mfa/enable', jsonPost({ code: code(secret) }, user.auth));
    assert.equal(enabled.status, 200);
    const recovery = (enabled.body.data.recoveryCodes as string[])[0] as string;
    assert.equal(await alive(stolen), false, 'the password-only session made before 2FA must be gone');
    assert.equal(await alive(user.token), true, 'the session that switched it on stays');

    // A new sign-in now needs the code, and the session it creates is gone once 2FA is switched off.
    const challenge = await http(stack, '/v1/auth/login', jsonPost({ email: user.email, password: user.password }));
    assert.equal(challenge.status, 401);
    const done = await http(stack, '/v1/auth/mfa', jsonPost({ challenge: challenge.body.error.details.challenge, code: code(secret, 1) }));
    assert.equal(done.status, 200, JSON.stringify(done.body));
    const strong = done.body.data.session.token as string;
    assert.equal(await alive(strong), true);
    const off = await http(stack, '/v1/me/mfa/disable', jsonPost({ password: user.password, code: recovery }, user.auth)); // a recovery code: the TOTP window has no unused step left
    assert.equal(off.status, 200, JSON.stringify(off.body));
    assert.equal(await alive(strong), false, 'sessions made under 2FA end when it is switched off');
  });
});
