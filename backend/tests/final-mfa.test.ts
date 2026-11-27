/**
 * Final release, two-factor sign-in: the TOTP algorithm against the RFC 6238 test vectors, and the
 * whole flow through the real server — setup, enable, sign-in with a code, replay, recovery codes,
 * expiry, attempt limits, storage, disable, notices and the audit trail.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import { base32Decode, base32Encode, hotp, matchTotp, otpauthUri, totpStep } from '../src/security/totp.ts';
import type { Stack } from './e2e-support.ts';
import { http, jsonPost, register, startStack } from './e2e-support.ts';

describe('TOTP (RFC 6238 / RFC 4226)', () => {
  it('matches the RFC 6238 test vectors for SHA-1, SHA-256 and SHA-512 (8 digits)', () => {
    const keys = { sha1: Buffer.from('12345678901234567890'), sha256: Buffer.from('12345678901234567890123456789012'), sha512: Buffer.from('1234567890123456789012345678901234567890123456789012345678901234') };
    const vectors: Array<[number, string, string, string]> = [
      [59, '94287082', '46119246', '90693936'],
      [1111111109, '07081804', '68084774', '25091201'],
      [1111111111, '14050471', '67062674', '99943326'],
      [1234567890, '89005924', '91819424', '93441116'],
      [2000000000, '69279037', '90698825', '38618901'],
      [20000000000, '65353130', '77737706', '47863826'],
    ];
    for (const [seconds, sha1, sha256, sha512] of vectors) {
      const step = totpStep(seconds * 1000);
      assert.deepEqual([hotp(keys.sha1, step, 8, 'sha1'), hotp(keys.sha256, step, 8, 'sha256'), hotp(keys.sha512, step, 8, 'sha512')], [sha1, sha256, sha512], `T=${seconds}`);
    }
  });

  it('base32 round trip; codes are accepted one step either side, not two; malformed codes are refused', () => {
    const raw = Buffer.from('12345678901234567890');
    assert.equal(base32Encode(raw), 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    assert.deepEqual(base32Decode('gezd gnbv-gy3t qojq gezd gnbv gy3t qojq'), raw);
    const secret = base32Encode(raw);
    const at = 1_800_000_000_000;
    const code = (offsetSteps: number) => hotp(raw, totpStep(at) + offsetSteps);
    assert.equal(matchTotp(secret, code(0), at), totpStep(at));
    assert.equal(matchTotp(secret, code(-1), at), totpStep(at) - 1);
    assert.equal(matchTotp(secret, code(1), at), totpStep(at) + 1);
    assert.equal(matchTotp(secret, code(2), at), null);
    assert.equal(matchTotp(secret, code(-2), at), null);
    for (const bad of ['', '12345', '1234567', 'abcdef', '12 345']) assert.equal(matchTotp(secret, bad, at), null, bad);
    assert.equal(otpauthUri(secret, 'me@example.com'), 'otpauth://totp/VeltriX%3Ame%40example.com?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=VeltriX&algorithm=SHA1&digits=6&period=30');
  });
});

describe('Two-factor sign-in through the real server', () => {
  let bybit: FakeBybitServer;
  let stack: Stack;
  before(async () => {
    bybit = new FakeBybitServer({ deltaIntervalMs: 200 });
    stack = await startStack(await bybit.start(), { LOGIN_MAX_FAILURES: '5' });
  });
  after(async () => {
    await stack.app.stop();
    await bybit.stop();
  });
  const now = (secret: string, offset = 0) => hotp(base32Decode(secret), totpStep(Date.now()) + offset);
  const login = (email: string, password: string) => http(stack, '/v1/auth/login', jsonPost({ email, password }));
  const second = (challenge: string, code: string) => http(stack, '/v1/auth/mfa', jsonPost({ challenge, code }));

  async function withMfa() {
    const user = await register(stack);
    const setup = await http(stack, '/v1/me/mfa/setup', jsonPost({ password: user.password }, user.auth));
    assert.equal(setup.status, 200, JSON.stringify(setup.body));
    const secret = setup.body.data.secret as string;
    const enabled = await http(stack, '/v1/me/mfa/enable', jsonPost({ code: now(secret) }, user.auth));
    assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
    return { user, secret, recovery: enabled.body.data.recoveryCodes as string[] };
  }

  it('setup needs the password; the seed is shown once and stored sealed; a wrong first code does not switch it on', async () => {
    const user = await register(stack);
    assert.deepEqual((await http(stack, '/v1/me/mfa', { headers: user.auth })).body.data, { enabled: false, enabledAt: null, recoveryCodesLeft: 0 });
    assert.equal((await http(stack, '/v1/me/mfa/setup', jsonPost({ password: 'wrong-pass-9' }, user.auth))).status, 401);
    assert.equal((await http(stack, '/v1/me/mfa/setup', jsonPost({ password: user.password }))).status, 401, 'needs a session');
    const setup = await http(stack, '/v1/me/mfa/setup', jsonPost({ password: user.password }, user.auth));
    const secret = setup.body.data.secret as string;
    assert.match(secret, /^[A-Z2-7]{32}$/);
    assert.match(setup.body.data.otpauthUri, /^otpauth:\/\/totp\/VeltriX%3A.*\?secret=[A-Z2-7]{32}&issuer=VeltriX/);
    const stored = stack.app.db.get<{ totp_pending: string; totp_secret: string | null }>('SELECT totp_pending, totp_secret FROM users WHERE id = ?', user.userId);
    assert.ok(stored !== undefined && stored.totp_pending.startsWith('v1.') && !stored.totp_pending.includes(secret) && stored.totp_secret === null);
    const wrong = await http(stack, '/v1/me/mfa/enable', jsonPost({ code: now(secret) === '000000' ? '111111' : '000000' }, user.auth));
    assert.deepEqual([wrong.status, wrong.body.error.code], [401, 'MFA_INVALID']);
    assert.equal((await http(stack, '/v1/me/mfa', { headers: user.auth })).body.data.enabled, false);
  });

  it('with the second factor on, the password alone gives no session; the code from the app does; a code works only once', async () => {
    const { user, secret, recovery } = await withMfa();
    assert.equal(recovery.length, 8);
    for (const c of recovery) assert.match(c, /^[a-z2-9]{4}-[a-z2-9]{4}$/);
    const status = (await http(stack, '/v1/me/mfa', { headers: user.auth })).body.data;
    assert.deepEqual([status.enabled, status.recoveryCodesLeft], [true, 8]);

    const first = await login(user.email, user.password);
    assert.deepEqual([first.status, first.body.error.code], [401, 'MFA_REQUIRED']);
    assert.equal(first.body.data, undefined, 'no session, no user data');
    const challenge = first.body.error.details.challenge as string;
    assert.match(challenge, /^vxm_/);
    // The step used by «enable» is spent: the same code can not sign in.
    const replay = await second(challenge, now(secret));
    assert.deepEqual([replay.status, replay.body.error.code], [401, 'MFA_INVALID']);
    assert.match(replay.body.error.message, /уже использован/);
    // The next step's code (the phone is a little ahead) is accepted, once.
    const ok = await second(challenge, now(secret, 1));
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.match(ok.body.data.session.token, /^vxs_/);
    assert.equal(ok.body.data.user.id, user.userId);
    // The challenge is consumed.
    assert.equal((await second(challenge, now(secret, 1))).body.error.code, 'MFA_INVALID');
    // The sign-in left a notice.
    const notes = (await http(stack, '/v1/notifications', { headers: user.auth })).body.data.items.map((n: { title: string }) => n.title);
    assert.ok(notes.includes('Двухфакторный вход включён') && notes.includes('Новый вход в аккаунт'), notes.join(' | '));
  });

  it('a recovery code signs in once; a wrong code five times closes the second step; a challenge dies after five tries', async () => {
    const { user, recovery } = await withMfa();
    const c1 = (await login(user.email, user.password)).body.error.details.challenge as string;
    const viaRecovery = await second(c1, `  ${recovery[0]?.toUpperCase()} `);
    assert.equal(viaRecovery.status, 200, JSON.stringify(viaRecovery.body));
    const c2 = (await login(user.email, user.password)).body.error.details.challenge as string;
    assert.equal((await second(c2, recovery[0] as string)).body.error.code, 'MFA_INVALID', 'a recovery code is one-time');
    assert.equal((await http(stack, '/v1/me/mfa', { headers: user.auth })).body.data.recoveryCodesLeft, 7);

    // Guessing: the challenge allows 5 tries (one used above), then it is gone.
    const tries: number[] = [];
    for (let i = 0; i < 4; i++) tries.push((await second(c2, '000001')).status);
    assert.deepEqual(tries, [401, 401, 401, 401], 'each wrong code is refused');
    const dead = await second(c2, '000001');
    assert.deepEqual([dead.status, dead.body.error.code, dead.body.error.details?.restart], [401, 'MFA_INVALID', true], 'the sixth try on one challenge: start again');
    // The account-wide counter: after 5 failures even a fresh challenge with a right code is refused for now.
    const c3 = (await login(user.email, user.password)).body.error.details.challenge as string;
    const locked = await second(c3, recovery[1] as string);
    assert.deepEqual([locked.status, locked.body.error.code], [429, 'RATE_LIMITED']);
    const audit = stack.app.db.all<{ event: string; details: string }>("SELECT event, details FROM audit_log WHERE user_id = ? AND event LIKE 'auth.mfa%'", user.userId).map((r) => r.event);
    for (const e of ['auth.mfa_enabled', 'auth.mfa_challenge', 'auth.mfa_recovery_used', 'auth.mfa_failed', 'auth.mfa_locked']) assert.ok(audit.includes(e), e);
    const trail = JSON.stringify(stack.app.db.all('SELECT details FROM audit_log WHERE user_id = ?', user.userId));
    for (const c of recovery) assert.ok(!trail.includes(c), 'no recovery code in the audit trail');
  });

  it('an expired challenge is refused; a forged one is refused; nothing leaks which accounts have MFA', async () => {
    const { user, secret } = await withMfa();
    const challenge = (await login(user.email, user.password)).body.error.details.challenge as string;
    stack.app.db.run('UPDATE mfa_challenges SET expires_at = 1');
    const late = await second(challenge, now(secret, 1));
    assert.deepEqual([late.body.error.code, late.body.error.details.restart], ['MFA_INVALID', true]);
    const forged = await second(`vxm_${'A'.repeat(32)}`, now(secret, 1));
    assert.equal(forged.body.error.code, 'MFA_INVALID');
    // A wrong password on an MFA account looks exactly like on any other account.
    const wrongPw = await login(user.email, 'wrong-pass-1');
    const other = await register(stack);
    const wrongPwOther = await login(other.email, 'wrong-pass-1');
    assert.deepEqual([wrongPw.status, wrongPw.body.error.code], [wrongPwOther.status, wrongPwOther.body.error.code]);
  });

  it('switching it off needs the password AND a code; then the password alone signs in again', async () => {
    const { user, secret } = await withMfa();
    assert.equal((await http(stack, '/v1/me/mfa/disable', jsonPost({ password: user.password, code: '123456' }, user.auth))).body.error.code, 'MFA_INVALID');
    assert.equal((await http(stack, '/v1/me/mfa/disable', jsonPost({ password: 'wrong-pass-2', code: now(secret, 1) }, user.auth))).status, 401);
    const off = await http(stack, '/v1/me/mfa/disable', jsonPost({ password: user.password, code: now(secret, 1) }, user.auth));
    assert.equal(off.status, 200, JSON.stringify(off.body));
    assert.deepEqual(off.body.data, { enabled: false, enabledAt: null, recoveryCodesLeft: 0 });
    assert.equal((await login(user.email, user.password)).status, 200);
    const row = stack.app.db.get<{ totp_secret: string | null }>('SELECT totp_secret FROM users WHERE id = ?', user.userId);
    assert.equal(row?.totp_secret, null, 'the seed is deleted');
  });
});
