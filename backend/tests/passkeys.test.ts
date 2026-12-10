/**
 * Passkeys (WebAuthn): the strict CBOR decoder, the ceremony checks as pure functions, the settings,
 * and the whole flow through the real server with a software authenticator (tests/webauthn-authenticator.ts):
 * add, list, rename, delete, sign-in without a password, second step instead of a TOTP code,
 * replay, expiry, binding, cloning detection, other accounts' credentials, re-checks, audit, limits.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { loadConfig } from '../src/config/config.ts';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import { decodeCbor, decodeCborPrefix } from '../src/security/webauthn/cbor.ts';
import { readPasskeyConfig } from '../src/security/webauthn/passkey-config.ts';
import { counterRegressed, parseAuthenticatorData, verifyAssertion, verifyRegistration, WebAuthnError } from '../src/security/webauthn/webauthn.ts';
import type { RelyingParty, WebAuthnFailure } from '../src/security/webauthn/webauthn.ts';
import { base32Decode, hotp, totpStep } from '../src/security/totp.ts';
import type { Stack, TestUser } from './e2e-support.ts';
import { http, json, jsonPost, register, startStack, TEST_ENV } from './e2e-support.ts';
import { b64u, cbor, SoftAuthenticator, UP, UV } from './webauthn-authenticator.ts';
import type { CborIn } from './webauthn-authenticator.ts';

const RP: RelyingParty = { rpId: 'localhost', origins: ['http://localhost:8081'], requireUserVerification: true };
const CHALLENGE = b64u(Buffer.alloc(32, 7));

function failsWith(reason: WebAuthnFailure, fn: () => unknown): void {
  assert.throws(fn, (error: unknown) => error instanceof WebAuthnError && error.reason === reason, `expected ${reason}`);
}

describe('strict CBOR decoder', () => {
  it('decodes what WebAuthn uses: integers, byte and text strings, arrays, maps, simple values', () => {
    const value = decodeCbor(cbor(new Map<number | string, CborIn>([[1, 2], [-1, 'ок'], ['b', Buffer.from([1, 2])], ['a', [true, false, null, 2 ** 40]]])));
    assert.ok(value instanceof Map);
    assert.equal(value.get(1), 2);
    assert.equal(value.get(-1), 'ок');
    assert.deepEqual(Buffer.from(value.get('b') as Uint8Array), Buffer.from([1, 2]));
    assert.deepEqual(value.get('a'), [true, false, null, 2 ** 40]);
  });

  it('refuses trailing bytes, truncation, indefinite lengths, tags, floats and undefined', () => {
    assert.throws(() => decodeCbor(Buffer.concat([cbor(1), Buffer.from([0])])), /trailing/);
    assert.throws(() => decodeCbor(Buffer.from([0x42, 0x01])), /end of input/);
    assert.throws(() => decodeCbor(Buffer.from([0x5f, 0x41, 0x00, 0xff])), /indefinite/);
    assert.throws(() => decodeCbor(Buffer.from([0x9f, 0xff])), /indefinite/);
    assert.throws(() => decodeCbor(Buffer.from([0xc0, 0x60])), /tags/);
    assert.throws(() => decodeCbor(Buffer.from([0xf9, 0x3c, 0x00])), /floats/);
    assert.throws(() => decodeCbor(Buffer.from([0xf7])), /floats|simple/);
    assert.throws(() => decodeCbor(Buffer.from([0x1c])), /reserved/);
  });

  it('refuses oversized declarations before allocating, too many items, too deep nesting, too long input', () => {
    // A byte string that claims 4 GiB, an array that claims 2^32 items.
    assert.throws(() => decodeCbor(Buffer.from([0x5a, 0xff, 0xff, 0xff, 0xff, 0x00])), /end of input/);
    assert.throws(() => decodeCbor(Buffer.from([0x9a, 0xff, 0xff, 0xff, 0xff])), /too long/);
    assert.throws(() => decodeCbor(Buffer.from([0x1b, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])), /too large/);
    assert.throws(() => decodeCbor(cbor(Array.from({ length: 65 }, () => 0))), /too long/);
    let nested: CborIn = 0;
    for (let i = 0; i < 9; i += 1) nested = [nested];
    assert.throws(() => decodeCbor(cbor(nested)), /deeply/);
    let ok: CborIn = 0;
    for (let i = 0; i < 8; i += 1) ok = [ok];
    assert.doesNotThrow(() => decodeCbor(cbor(ok)));
    assert.throws(() => decodeCbor(cbor(Buffer.alloc(20_000))), /input too long/);
  });

  it('refuses duplicate map keys, non-scalar keys and invalid UTF-8', () => {
    assert.throws(() => decodeCbor(Buffer.concat([Buffer.from([0xa2]), cbor(1), cbor(1), cbor(1), cbor(2)])), /duplicate/);
    assert.throws(() => decodeCbor(Buffer.concat([Buffer.from([0xa1]), cbor([1]), cbor(1)])), /keys/);
    assert.throws(() => decodeCbor(Buffer.from([0x62, 0xc3, 0x28])), /UTF-8/);
  });

  it('decodes a prefix and reports where it ended', () => {
    const bytes = Buffer.concat([Buffer.from([9, 9]), cbor('x'), Buffer.from([1])]);
    assert.deepEqual(decodeCborPrefix(bytes, 2), { value: 'x', end: 4 });
  });
});

describe('WebAuthn ceremony checks (pure)', () => {
  it('registration: ES256 and RS256 happy paths; attestation statements of other formats are ignored, "none" must be empty', () => {
    for (const alg of [-7, -257] as const) {
      const a = new SoftAuthenticator({ alg });
      const result = verifyRegistration(a.create({ challenge: CHALLENGE }), CHALLENGE, RP);
      assert.equal(result.alg, alg);
      assert.equal(result.credentialId, a.id);
      assert.equal(result.attestationFormat, 'none');
    }
    const a = new SoftAuthenticator();
    assert.equal(verifyRegistration(a.create({ challenge: CHALLENGE }, { fmt: 'packed', attStmt: new Map<number | string, CborIn>([['alg', -7], ['sig', Buffer.alloc(8)]]) }), CHALLENGE, RP).attestationFormat, 'packed');
    failsWith('attestation_object', () => verifyRegistration(a.create({ challenge: CHALLENGE }, { attStmt: new Map<number | string, CborIn>([['x', 1]]) }), CHALLENGE, RP));
  });

  it('registration: origin, rpId, type, challenge, cross-origin, UP, UV, credential id, key, trailing bytes', () => {
    const a = new SoftAuthenticator();
    const reg = (o: Parameters<SoftAuthenticator['create']>[1]) => () => verifyRegistration(a.create({ challenge: CHALLENGE }, o), CHALLENGE, RP);
    failsWith('origin', reg({ origin: 'https://evil.example' }));
    failsWith('origin', reg({ origin: 'http://localhost:8081.evil.example' }));
    failsWith('rp_id', reg({ rpId: 'evil.example' }));
    failsWith('type', reg({ type: 'webauthn.get' }));
    failsWith('challenge', reg({ challenge: b64u(Buffer.alloc(32, 8)) }));
    failsWith('cross_origin', reg({ crossOrigin: true }));
    failsWith('user_presence', reg({ flags: UV }));
    failsWith('user_verification', reg({ flags: UP }));
    assert.doesNotThrow(() => verifyRegistration(a.create({ challenge: CHALLENGE }, { flags: UP }), CHALLENGE, { ...RP, requireUserVerification: false }));
    failsWith('credential_id', reg({ reportedId: b64u(Buffer.alloc(32, 1)) }));
    failsWith('authenticator_data', reg({ tamperAuthData: (d) => Buffer.concat([d, Buffer.from([0])]) }));
    failsWith('authenticator_data', reg({ tamperAuthData: (d) => d.subarray(0, d.length - 3) }));
    const p384 = a.coseKey();
    p384.set(-1, 2);
    failsWith('public_key', () => {
      const bad = new SoftAuthenticator();
      const data = bad.authData(UP | UV | 0x40, 0, 'localhost', { coseKey: p384 });
      const att = cbor(new Map<number | string, CborIn>([['fmt', 'none'], ['attStmt', new Map()], ['authData', data]]));
      const reg2 = bad.create({ challenge: CHALLENGE });
      verifyRegistration({ ...reg2, attestationObject: b64u(att) }, CHALLENGE, RP);
    });
    failsWith('attestation_object', () => verifyRegistration({ ...a.create({ challenge: CHALLENGE }), attestationObject: b64u(Buffer.from([0xa1, 0x61])) }, CHALLENGE, RP));
  });

  it('a point that is not on the curve is refused', () => {
    const a = new SoftAuthenticator();
    const key = a.coseKey();
    key.set(-3, Buffer.alloc(32, 1));
    const data = a.authData(UP | UV | 0x40, 0, 'localhost', { coseKey: key });
    const att = cbor(new Map<number | string, CborIn>([['fmt', 'none'], ['attStmt', new Map()], ['authData', data]]));
    failsWith('public_key', () => verifyRegistration({ ...a.create({ challenge: CHALLENGE }), attestationObject: b64u(att) }, CHALLENGE, RP));
  });

  it('assertion: signature, tampered data, flags, origin, user handle', () => {
    for (const alg of [-7, -257] as const) {
      const a = new SoftAuthenticator({ alg, signCount: 5 });
      const reg = verifyRegistration(a.create({ challenge: CHALLENGE, user: { id: 'handle-1' } }), CHALLENGE, RP);
      const stored = { credentialId: reg.credentialId, alg: reg.alg, spki: reg.spki, userHandle: 'handle-1' };
      const ok = verifyAssertion(a.get({ challenge: CHALLENGE }), CHALLENGE, stored, RP, true);
      assert.equal(ok.signCount, 6);
      failsWith('signature', () => verifyAssertion(a.get({ challenge: CHALLENGE }, { tamperSignature: (s) => Buffer.concat([s.subarray(0, s.length - 1), Buffer.from([(s[s.length - 1] as number) ^ 1])]) }), CHALLENGE, stored, RP, true));
      failsWith('signature', () => verifyAssertion(a.get({ challenge: CHALLENGE }, { tamperAuthData: (d) => Buffer.concat([d.subarray(0, 33), Buffer.from([0, 0, 0x10, 0])]) }), CHALLENGE, stored, RP, true));
      failsWith('user_presence', () => verifyAssertion(a.get({ challenge: CHALLENGE }, { flags: UV }), CHALLENGE, stored, RP, true));
      failsWith('user_verification', () => verifyAssertion(a.get({ challenge: CHALLENGE }, { flags: UP }), CHALLENGE, stored, RP, true));
      failsWith('origin', () => verifyAssertion(a.get({ challenge: CHALLENGE }, { origin: 'https://evil.example' }), CHALLENGE, stored, RP, true));
      failsWith('rp_id', () => verifyAssertion(a.get({ challenge: CHALLENGE }, { rpId: 'evil.example' }), CHALLENGE, stored, RP, true));
      failsWith('type', () => verifyAssertion(a.get({ challenge: CHALLENGE }, { type: 'webauthn.create' }), CHALLENGE, stored, RP, true));
      failsWith('user_handle', () => verifyAssertion(a.get({ challenge: CHALLENGE }, { userHandle: 'someone-else' }), CHALLENGE, stored, RP, true));
    }
  });

  it('authenticatorData parsing accounts for every byte; the counter rule', () => {
    assert.throws(() => parseAuthenticatorData(Buffer.alloc(36)), WebAuthnError);
    assert.equal(parseAuthenticatorData(Buffer.alloc(37)).signCount, 0);
    // ED flag without extensions, AT flag with a zero-length id.
    assert.throws(() => parseAuthenticatorData(Buffer.concat([Buffer.alloc(32), Buffer.from([0x80]), Buffer.alloc(4)])), WebAuthnError);
    assert.throws(() => parseAuthenticatorData(Buffer.concat([Buffer.alloc(32), Buffer.from([0x40]), Buffer.alloc(4), Buffer.alloc(16), Buffer.from([0, 0])])), WebAuthnError);
    assert.equal(counterRegressed(0, 0), false);
    assert.equal(counterRegressed(5, 6), false);
    assert.equal(counterRegressed(5, 5), true);
    assert.equal(counterRegressed(5, 0), true);
  });
});

describe('passkey settings', () => {
  const read = (env: Record<string, string>, production: boolean) => {
    const problems: string[] = [];
    return { config: readPasskeyConfig(env, production, problems), problems };
  };
  it('safe local defaults; production is off unless origins are given; on with no origins refuses to start', () => {
    const dev = read({}, false);
    assert.deepEqual([dev.config.enabled, dev.config.rpId, dev.config.requireUserVerification, dev.problems], [true, 'localhost', true, []]);
    assert.ok(dev.config.origins.includes('http://localhost:8081'));
    assert.equal(read({}, true).config.enabled, false);
    assert.match(read({ PASSKEYS: 'on' }, true).problems.join(), /PASSKEY_ORIGINS/);
    assert.throws(() => loadConfig({ ...TEST_ENV, NODE_ENV: 'production', DATABASE_PATH: '/tmp/x.db', PASSKEYS: 'on' }), /PASSKEY_ORIGINS/);
    const prod = read({ PASSKEY_RP_ID: 'example.com', PASSKEY_ORIGINS: 'https://app.example.com' }, true);
    assert.deepEqual([prod.config.enabled, prod.problems], [true, []]);
  });
  it('refuses http outside localhost, origins outside the RP ID, and malformed values', () => {
    assert.match(read({ PASSKEY_RP_ID: 'example.com', PASSKEY_ORIGINS: 'http://app.example.com' }, true).problems.join(), /https/);
    assert.match(read({ PASSKEY_RP_ID: 'localhost', PASSKEY_ORIGINS: 'http://localhost:8081' }, true).problems.join(), /https/);
    assert.match(read({ PASSKEY_RP_ID: 'example.com', PASSKEY_ORIGINS: 'https://example.org' }, true).problems.join(), /not within/);
    assert.match(read({ PASSKEY_RP_ID: 'example.com', PASSKEY_ORIGINS: 'https://app.example.com/path' }, true).problems.join(), /exact origin/);
    assert.match(read({ PASSKEY_RP_ID: 'https://example.com', PASSKEY_ORIGINS: 'https://example.com' }, true).problems.join(), /RP_ID/);
    assert.match(read({ PASSKEYS: 'maybe' }, false).problems.join(), /on or off/);
    assert.match(read({ PASSKEY_USER_VERIFICATION: 'never' }, false).problems.join(), /required or preferred/);
    assert.equal(read({ PASSKEYS: 'off', PASSKEY_ORIGINS: 'nonsense' }, true).problems.length, 0, 'off: nothing else is checked');
  });
});

describe('Passkeys through the real server', () => {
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

  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => http(stack, path, jsonPost(body, headers));
  const audit = (userId: string) => stack.app.db.all<{ event: string; details: string }>('SELECT event, details FROM audit_log WHERE user_id = ? ORDER BY seq', userId);
  const options = async (user: TestUser) => {
    const res = await post('/v1/me/passkeys/options', { password: user.password }, user.auth);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.data;
  };
  async function addPasskey(user: TestUser, authenticator = new SoftAuthenticator(), name?: string) {
    const opts = await options(user);
    const res = await post('/v1/me/passkeys', { ...authenticator.create(opts), ...(name !== undefined ? { name } : {}) }, user.auth);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return { authenticator, passkey: res.body.data.passkey, opts };
  }
  const loginOptions = async () => (await post('/v1/auth/passkey/options', {})).body.data;

  it('happy path: add a passkey (fresh password), list it, sign in without a password; audit and notices', async () => {
    assert.deepEqual((await http(stack, '/v1/auth/passkey')).body.data, { enabled: true });
    const user = await register(stack);
    const { authenticator, passkey, opts } = await addPasskey(user, new SoftAuthenticator(), 'Ноутбук');
    assert.equal(opts.rp.id, 'localhost');
    assert.equal(opts.attestation, 'none');
    assert.equal(opts.authenticatorSelection.userVerification, 'required');
    assert.ok(!opts.user.id.includes(user.userId) && opts.user.id.length >= 43, 'the user handle is random, not the account id');
    assert.equal(Buffer.from(opts.challenge, 'base64url').length, 32);
    assert.match(passkey.id, /^pk_/);
    assert.equal(passkey.name, 'Ноутбук');
    const list = (await http(stack, '/v1/me/passkeys', { headers: user.auth })).body.data;
    assert.equal(list.enabled, true);
    assert.deepEqual(list.passkeys.map((p: { id: string; blocked: boolean }) => [p.id, p.blocked]), [[passkey.id, false]]);
    const stored = stack.app.db.get<{ public_key: string; credential_id: string }>('SELECT public_key, credential_id FROM webauthn_credentials WHERE id = ?', passkey.id);
    assert.equal(stored?.credential_id, authenticator.id);

    const signIn = await post('/v1/auth/passkey', authenticator.get(await loginOptions()), { 'user-agent': 'passkey-test' });
    assert.equal(signIn.status, 200, JSON.stringify(signIn.body));
    assert.equal(signIn.body.data.user.id, user.userId);
    const me = await http(stack, '/v1/me', { headers: { authorization: `Bearer ${signIn.body.data.session.token}` } });
    assert.equal(me.status, 200);

    const events = audit(user.userId).map((r) => r.event);
    for (const e of ['auth.passkey_added', 'auth.passkey_login', 'auth.login']) assert.ok(events.includes(e), e);
    const notes = (await http(stack, '/v1/notifications', { headers: user.auth })).body.data.items.map((n: { title: string }) => n.title);
    assert.ok(notes.includes('Добавлен ключ доступа'));
    assert.ok(notes.includes('Новый вход в аккаунт'));
  });

  it('the website gets the session as a cookie, not the token', async () => {
    const user = await register(stack);
    const { authenticator } = await addPasskey(user);
    const res = await post('/v1/auth/passkey', authenticator.get(await loginOptions()), { 'x-veltrix-client': 'VeltriX web' });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.session.token, 'cookie');
    assert.match(res.headers.get('set-cookie') ?? '', /vx_session=vxs_.*HttpOnly.*SameSite=Strict/);
  });

  it('adding needs a session and the right password (re-check lockout applies)', async () => {
    const user = await register(stack);
    assert.equal((await post('/v1/me/passkeys/options', { password: user.password })).status, 401);
    const wrong = await post('/v1/me/passkeys/options', { password: 'wrong-pass-9' }, user.auth);
    assert.equal(wrong.status, 401);
    assert.ok(audit(user.userId).some((r) => r.event === 'auth.reauth_failed'));
    assert.equal((await post('/v1/me/passkeys/options', {}, user.auth)).status, 400);
  });

  it('a challenge is single use, expires, and is bound to the ceremony, the account and the session', async () => {
    const user = await register(stack);
    const authenticator = new SoftAuthenticator();
    const opts = await options(user);
    const response = authenticator.create(opts);
    assert.equal((await post('/v1/me/passkeys', response, user.auth)).status, 201);
    // Replay of the same registration.
    const replay = await post('/v1/me/passkeys', response, user.auth);
    assert.equal(replay.status, 400);
    assert.equal(replay.body.error.details.reason, 'challenge');

    // Replay of the same sign-in assertion.
    const assertion = authenticator.get(await loginOptions());
    assert.equal((await post('/v1/auth/passkey', assertion)).status, 200);
    assert.equal((await post('/v1/auth/passkey', assertion)).status, 401);

    // Expired.
    const late = await loginOptions();
    stack.app.db.run('UPDATE webauthn_challenges SET expires_at = 1');
    assert.equal((await post('/v1/auth/passkey', authenticator.get(late))).status, 401);

    // A registration challenge can not be used to sign in, nor a sign-in challenge to register.
    const regOpts = await options(user);
    assert.equal((await post('/v1/auth/passkey', authenticator.get(regOpts))).status, 401);
    const other = new SoftAuthenticator();
    const asLogin = await post('/v1/me/passkeys', other.create(await loginOptions()), user.auth);
    assert.equal(asLogin.status, 400);

    // Wrong challenge altogether.
    assert.equal((await post('/v1/auth/passkey', authenticator.get({ challenge: b64u(Buffer.alloc(32, 3)) }))).status, 401);

    // Bound to the session that re-checked the password: another session of the same account can not use it.
    const second = await post('/v1/auth/login', { email: user.email, password: user.password });
    const otherSession = { authorization: `Bearer ${second.body.data.session.token}` };
    const boundOpts = await options(user);
    const fromOther = await post('/v1/me/passkeys', new SoftAuthenticator().create(boundOpts), otherSession);
    assert.equal(fromOther.status, 400);

    // Bound to the account.
    const stranger = await register(stack);
    const strangerOpts = await options(stranger);
    assert.equal((await post('/v1/me/passkeys', new SoftAuthenticator().create(strangerOpts), user.auth)).status, 400);

    const reasons = audit(user.userId).filter((r) => r.event === 'auth.passkey_failed').map((r) => JSON.parse(r.details).reason);
    assert.ok(reasons.includes('challenge'));
  });

  it('wrong origin, wrong RP ID, missing UP or UV, tampered signature or data are refused through the server', async () => {
    const user = await register(stack);
    const { authenticator } = await addPasskey(user);
    const cases: Array<[Parameters<SoftAuthenticator['get']>[1], WebAuthnFailure]> = [
      [{ origin: 'https://evil.example' }, 'origin'],
      [{ rpId: 'evil.example' }, 'rp_id'],
      [{ flags: UV }, 'user_presence'],
      [{ flags: UP }, 'user_verification'],
      [{ tamperSignature: (s) => Buffer.from(s.map((b, i) => (i === 10 ? b ^ 0xff : b))) }, 'signature'],
      [{ tamperAuthData: (d) => Buffer.concat([d.subarray(0, 32), Buffer.from([(d[32] as number) | 0x10 | 0x08]), d.subarray(33)]) }, 'signature'],
      [{ crossOrigin: true }, 'cross_origin'],
    ];
    for (const [override, reason] of cases) {
      const res = await post('/v1/auth/passkey', authenticator.get(await loginOptions(), override));
      assert.equal(res.status, 401, reason);
      assert.equal(res.body.error.code, 'INVALID_CREDENTIALS');
    }
    const reasons = stack.app.db.all<{ details: string }>("SELECT details FROM audit_log WHERE event = 'auth.passkey_failed'").map((r) => JSON.parse(r.details).reason);
    for (const [, reason] of cases) assert.ok(reasons.includes(reason), reason);
    // Registration with a wrong origin or RP ID.
    for (const override of [{ origin: 'https://evil.example' }, { rpId: 'evil.example' }, { flags: UP }]) {
      const res = await post('/v1/me/passkeys', new SoftAuthenticator().create(await options(user), override), user.auth);
      assert.equal(res.status, 400);
    }
    // Still exactly one passkey, and it still works.
    assert.equal((await http(stack, '/v1/me/passkeys', { headers: user.auth })).body.data.passkeys.length, 1);
    assert.equal((await post('/v1/auth/passkey', authenticator.get(await loginOptions()))).status, 200);
  });

  it('a malformed or oversized attestation object is refused without harm', async () => {
    const user = await register(stack);
    const a = new SoftAuthenticator();
    let nested: CborIn = 0;
    for (let i = 0; i < 40; i += 1) nested = [nested];
    const bodies = [
      cbor(nested),
      Buffer.from([0xbf, 0xff]),
      Buffer.from([0x9b, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]),
      Buffer.concat([Buffer.from(b64u(Buffer.alloc(0)), 'utf8'), Buffer.from([0xa0, 0x00])]),
      Buffer.concat([cbor(new Map<number | string, CborIn>([['fmt', 'none'], ['attStmt', new Map()], ['authData', Buffer.alloc(37)]])), Buffer.from([0])]),
    ];
    for (const body of bodies) {
      const res = await post('/v1/me/passkeys', { ...a.create(await options(user)), attestationObject: b64u(body) }, user.auth);
      assert.equal(res.status, 400, body.toString('hex').slice(0, 40));
    }
    const huge = await post('/v1/me/passkeys', { ...a.create(await options(user)), attestationObject: b64u(Buffer.alloc(9_000)) }, user.auth);
    assert.equal(huge.status, 400);
    const overLimit = await post('/v1/me/passkeys', { ...a.create(await options(user)), attestationObject: 'A'.repeat(20_000) }, user.auth);
    assert.ok(overLimit.status === 400 || overLimit.status === 413);
  });

  it('one credential id can be registered once, in one account', async () => {
    const user = await register(stack);
    const { authenticator } = await addPasskey(user);
    const again = await post('/v1/me/passkeys', authenticator.create(await options(user)), user.auth);
    assert.equal(again.status, 409);
    const stranger = await register(stack);
    const clone = new SoftAuthenticator({ credentialId: authenticator.credentialId });
    const taken = await post('/v1/me/passkeys', clone.create(await options(stranger)), stranger.auth);
    assert.equal(taken.status, 409);
    assert.equal((await http(stack, '/v1/me/passkeys', { headers: stranger.auth })).body.data.passkeys.length, 0);
  });

  it('a signature counter that goes back blocks the credential, with an audit entry and a notice', async () => {
    const user = await register(stack);
    const authenticator = new SoftAuthenticator({ signCount: 10 });
    const { passkey } = await addPasskey(user, authenticator);
    assert.equal((await post('/v1/auth/passkey', authenticator.get(await loginOptions()))).status, 200);
    const cloned = await post('/v1/auth/passkey', authenticator.get(await loginOptions(), { signCount: 3 }));
    assert.equal(cloned.status, 401);
    const view = (await http(stack, '/v1/me/passkeys', { headers: user.auth })).body.data.passkeys.find((p: { id: string }) => p.id === passkey.id);
    assert.equal(view.blocked, true);
    assert.ok(audit(user.userId).some((r) => r.event === 'auth.passkey_counter_regression'));
    // Blocked: even a correct counter is no longer accepted.
    authenticator.signCount = 100;
    assert.equal((await post('/v1/auth/passkey', authenticator.get(await loginOptions()))).status, 401);
    const notes = (await http(stack, '/v1/notifications', { headers: user.auth })).body.data.items.map((n: { title: string }) => n.title);
    assert.ok(notes.includes('Ключ доступа заблокирован'));
  });

  it('rename and delete only one\'s own passkeys; delete needs the password; audit and notice', async () => {
    const owner = await register(stack);
    const stranger = await register(stack);
    const { passkey, authenticator } = await addPasskey(owner);
    const path = `/v1/me/passkeys/${passkey.id}`;
    assert.equal((await http(stack, path, json('PATCH', { name: 'Чужой' }, stranger.auth))).status, 404);
    assert.equal((await http(stack, path, json('DELETE', { password: stranger.password }, stranger.auth))).status, 404);
    assert.equal((await http(stack, '/v1/me/passkeys/pk_not-a-real-id', json('PATCH', { name: 'x' }, owner.auth))).status, 404);
    assert.equal((await http(stack, path, json('PATCH', { name: 'x' }))).status, 401);
    const renamed = await http(stack, path, json('PATCH', { name: '  Телефон‮  ' }, owner.auth));
    assert.equal(renamed.status, 200);
    assert.equal(renamed.body.data.passkey.name, 'Телефон');
    assert.equal((await http(stack, path, json('DELETE', {}, owner.auth))).status, 400);
    assert.equal((await http(stack, path, json('DELETE', { password: 'wrong-pass-9' }, owner.auth))).status, 401);
    assert.equal((await http(stack, '/v1/me/passkeys', { headers: owner.auth })).body.data.passkeys.length, 1);
    const removed = await http(stack, path, json('DELETE', { password: owner.password }, owner.auth));
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.body.data.passkeys, []);
    assert.equal((await post('/v1/auth/passkey', authenticator.get(await loginOptions()))).status, 401, 'a deleted passkey no longer signs in');
    const events = audit(owner.userId).map((r) => r.event);
    for (const e of ['auth.passkey_added', 'auth.passkey_renamed', 'auth.passkey_removed', 'auth.reauth_failed']) assert.ok(events.includes(e), e);
    assert.ok(!audit(stranger.userId).some((r) => r.event === 'auth.passkey_removed'));
    const notes = (await http(stack, '/v1/notifications', { headers: owner.auth })).body.data.items.map((n: { title: string }) => n.title);
    assert.ok(notes.includes('Ключ доступа удалён'));
  });

  it('passkey removal requires fresh proof for privileged actions on the retained session', async () => {
    const owner = await register(stack);
    const removed = await addPasskey(owner);
    const retained = await addPasskey(owner);
    const login = await post('/v1/auth/passkey', removed.authenticator.get(await loginOptions()));
    assert.equal(login.status, 200);
    const token = login.body.data.session.token as string;
    const session = stack.app.accounts.authenticate(token);
    assert.ok(session);
    assert.equal(stack.app.accounts.sessionSecondFactor(session.sessionId, session.userId), 'passkey');

    const response = await http(stack, `/v1/me/passkeys/${removed.passkey.id}`, json('DELETE', { password: owner.password }, {
      authorization: `Bearer ${token}`,
    }));
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.data.passkeys.map((key: { id: string }) => key.id), [retained.passkey.id]);
    assert.ok(stack.app.accounts.authenticate(token), 'ordinary session is retained');
    assert.equal(stack.app.accounts.sessionSecondFactor(session.sessionId, session.userId), null);
  });

  it('second step: a passkey instead of the TOTP code; codes keep working; another account\'s passkey does not', async () => {
    const user = await register(stack);
    const setup = await post('/v1/me/mfa/setup', { password: user.password }, user.auth);
    const secret = setup.body.data.secret as string;
    const code = (offset = 0) => hotp(base32Decode(secret), totpStep(Date.now()) + offset);
    assert.equal((await post('/v1/me/mfa/enable', { code: code() }, user.auth)).status, 200);
    const { authenticator } = await addPasskey(user);
    const stranger = await register(stack);
    const { authenticator: strangers } = await addPasskey(stranger);

    const login = async () => {
      const res = await post('/v1/auth/login', { email: user.email, password: user.password });
      assert.equal(res.body.error.code, 'MFA_REQUIRED');
      return res.body.error.details;
    };
    const first = await login();
    assert.equal(first.passkey, true);
    const mfaOpts = (await post('/v1/auth/passkey/mfa/options', { challenge: first.challenge })).body.data;
    assert.deepEqual(mfaOpts.allowCredentials.map((c: { id: string }) => c.id), [authenticator.id]);
    // The stranger's credential, with a challenge issued for this sign-in, is refused.
    const wrongUser = await post('/v1/auth/passkey/mfa', { challenge: first.challenge, ...strangers.get(mfaOpts) });
    assert.equal(wrongUser.status, 401);
    assert.equal(wrongUser.body.error.code, 'MFA_INVALID');
    assert.ok(audit(user.userId).some((r) => r.event === 'auth.mfa_failed'));
    // The challenge from options was consumed by the failed attempt: a fresh one is needed.
    const mfaOpts2 = (await post('/v1/auth/passkey/mfa/options', { challenge: first.challenge })).body.data;
    const ok = await post('/v1/auth/passkey/mfa', { challenge: first.challenge, ...authenticator.get(mfaOpts2) });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.data.user.id, user.userId);
    // The MFA challenge is used up.
    assert.equal((await post('/v1/auth/passkey/mfa/options', { challenge: first.challenge })).status, 404);

    // A WebAuthn challenge of one sign-in can not finish another.
    const a = await login();
    const b = await login();
    const optsA = (await post('/v1/auth/passkey/mfa/options', { challenge: a.challenge })).body.data;
    assert.equal((await post('/v1/auth/passkey/mfa', { challenge: b.challenge, ...authenticator.get(optsA) })).status, 401);

    // TOTP still works.
    const c = await login();
    const viaCode = await post('/v1/auth/mfa', { challenge: c.challenge, code: code(1) });
    assert.equal(viaCode.status, 200);

    // An account without passkeys gets no hint and no options.
    const plain = await register(stack);
    const plainSetup = await post('/v1/me/mfa/setup', { password: plain.password }, plain.auth);
    const plainSecret = plainSetup.body.data.secret as string;
    await post('/v1/me/mfa/enable', { code: hotp(base32Decode(plainSecret), totpStep(Date.now())) }, plain.auth);
    const plainLogin = await post('/v1/auth/login', { email: plain.email, password: plain.password });
    assert.equal(plainLogin.body.error.details.passkey, undefined);
    assert.equal((await post('/v1/auth/passkey/mfa/options', { challenge: plainLogin.body.error.details.challenge })).status, 404);
  });

  it('second step: failed passkey attempts count toward the account\'s MFA lockout', async () => {
    const user = await register(stack);
    const setup = await post('/v1/me/mfa/setup', { password: user.password }, user.auth);
    await post('/v1/me/mfa/enable', { code: hotp(base32Decode(setup.body.data.secret as string), totpStep(Date.now())) }, user.auth);
    const { authenticator } = await addPasskey(user);
    let locked = false;
    for (let i = 0; i < 8 && !locked; i += 1) {
      const login = await post('/v1/auth/login', { email: user.email, password: user.password });
      const challenge = login.body.error.details.challenge as string;
      const opts = (await post('/v1/auth/passkey/mfa/options', { challenge })).body.data;
      const res = await post('/v1/auth/passkey/mfa', { challenge, ...authenticator.get(opts, { tamperSignature: (s) => Buffer.from(s.map((b, j) => (j === 8 ? b ^ 1 : b))) }) });
      if (res.status === 429) locked = true;
      else assert.equal(res.status, 401);
    }
    assert.ok(locked, 'locked after LOGIN_MAX_FAILURES failures');
    assert.ok(audit(user.userId).some((r) => r.event === 'auth.mfa_locked'));
  });

  it('a suspended account can not sign in with a passkey', async () => {
    const user = await register(stack);
    const { authenticator } = await addPasskey(user);
    stack.app.db.run('UPDATE users SET suspended_at = 1 WHERE id = ?', user.userId);
    const res = await post('/v1/auth/passkey', authenticator.get(await loginOptions()));
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'ACCOUNT_SUSPENDED');
  });

  it('deleting the account deletes its passkeys and handle', async () => {
    const user = await register(stack);
    await addPasskey(user);
    assert.equal((await http(stack, '/v1/me/delete', jsonPost({ password: user.password }, user.auth))).status, 200);
    assert.equal(stack.app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM webauthn_credentials WHERE user_id = ?', user.userId)?.n, 0);
    assert.equal(stack.app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM webauthn_user_handles WHERE user_id = ?', user.userId)?.n, 0);
  });
});

describe('Passkeys: rate limits and the off switch', () => {
  let bybit: FakeBybitServer;
  let limited: Stack;
  let off: Stack;
  before(async () => {
    bybit = new FakeBybitServer({ deltaIntervalMs: 200 });
    const feed = await bybit.start();
    limited = await startStack(feed, { AUTH_RATE_LIMIT_BURST: '3', AUTH_RATE_LIMIT_PER_MIN: '1' });
    off = await startStack(feed, { PASSKEYS: 'off' });
  });
  after(async () => {
    await limited.app.stop();
    await off.app.stop();
    await bybit.stop();
  });

  it('passkey sign-in routes share the per-address auth rate limit', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 4; i += 1) statuses.push((await http(limited, '/v1/auth/passkey/options', jsonPost({}))).status);
    assert.deepEqual(statuses, [200, 200, 200, 429]);
    const blocked = await http(limited, '/v1/auth/passkey', jsonPost({ id: 'AAAA', clientDataJSON: 'AAAA', authenticatorData: 'AAAA', signature: 'AAAA' }));
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get('retry-after')) >= 1);
  });

  it('PASSKEYS=off: the feature reports off and its routes do nothing', async () => {
    assert.deepEqual((await http(off, '/v1/auth/passkey')).body.data, { enabled: false });
    assert.equal((await http(off, '/v1/auth/passkey/options', jsonPost({}))).status, 404);
    const user = await register(off);
    assert.equal((await http(off, '/v1/me/passkeys', { headers: user.auth })).body.data.enabled, false);
    assert.equal((await http(off, '/v1/me/passkeys/options', jsonPost({ password: user.password }, user.auth))).status, 404);
  });
});
