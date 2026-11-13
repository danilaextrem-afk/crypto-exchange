import {
  assertionJson,
  createPasskey,
  creationOptions,
  fromBase64Url,
  getPasskey,
  PASSKEYS_WEB_ONLY,
  passkeyErrorMessage,
  passkeySupport,
  registrationJson,
  requestOptions,
  toBase64Url,
} from '../passkeys';
import type { CredentialsLike } from '../passkeys';

const buf = (...bytes: number[]) => new Uint8Array(bytes).buffer;

describe('passkeys: base64url and the browser bridge', () => {
  it('base64url round trip for every length, and strict input', () => {
    for (let n = 0; n < 40; n += 1) {
      const bytes = new Uint8Array(Array.from({ length: n }, (_, i) => (i * 37 + n) & 0xff));
      const text = toBase64Url(bytes);
      expect(/^[A-Za-z0-9_-]*$/.test(text)).toBe(true);
      expect(Array.from(fromBase64Url(text))).toEqual(Array.from(bytes));
      expect(text).toBe(Buffer.from(bytes).toString('base64url'));
    }
    expect(() => fromBase64Url('ab+c')).toThrow('not base64url');
    expect(() => fromBase64Url('abcde')).toThrow('not base64url');
  });

  it('only the website in a secure browser with WebAuthn supports passkeys; the apps say so', () => {
    const credentials: CredentialsLike = { create: async () => null, get: async () => null };
    expect(passkeySupport({ platform: 'android' })).toBe('native-app');
    expect(passkeySupport({ platform: 'ios', credentials, publicKeyCredential: {} })).toBe('native-app');
    expect(passkeySupport({ platform: 'web' })).toBe('unsupported-browser');
    expect(passkeySupport({ platform: 'web', credentials, publicKeyCredential: {}, secureContext: false })).toBe('unsupported-browser');
    expect(passkeySupport({ platform: 'web', credentials, publicKeyCredential: {}, secureContext: true })).toBe('supported');
    expect(PASSKEYS_WEB_ONLY).toBe('Passkeys доступны в веб-версии');
  });

  it('turns server options into browser options (binary fields as bytes)', () => {
    const create = creationOptions({
      challenge: 'AQID',
      rp: { id: 'localhost', name: 'VeltriX' },
      user: { id: 'BAUG', name: 'a@b.c', displayName: 'A' },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      timeout: 1000,
      attestation: 'none',
      authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
      excludeCredentials: [{ type: 'public-key', id: 'BwgJ', transports: ['internal'] }],
    });
    expect(Array.from(new Uint8Array(create.challenge as ArrayBuffer))).toEqual([1, 2, 3]);
    expect(Array.from(new Uint8Array(create.user.id as ArrayBuffer))).toEqual([4, 5, 6]);
    expect(Array.from(new Uint8Array(create.excludeCredentials?.[0]?.id as ArrayBuffer))).toEqual([7, 8, 9]);
    const get = requestOptions({ challenge: 'AQID', rpId: 'localhost', timeout: 1000, userVerification: 'required', allowCredentials: [] });
    expect(get.rpId).toBe('localhost');
    expect(get.userVerification).toBe('required');
  });

  it('turns the browser answer into what the server expects', () => {
    const reg = registrationJson({ type: 'public-key', rawId: buf(1, 2, 3), response: { clientDataJSON: buf(4), attestationObject: buf(5, 6), getTransports: () => ['internal'] } });
    expect(reg).toEqual({ id: 'AQID', clientDataJSON: 'BA', attestationObject: 'BQY', transports: ['internal'] });
    const got = assertionJson({ type: 'public-key', rawId: buf(1), response: { clientDataJSON: buf(2), authenticatorData: buf(3), signature: buf(4), userHandle: buf(5) } });
    expect(got).toEqual({ id: 'AQ', clientDataJSON: 'Ag', authenticatorData: 'Aw', signature: 'BA', userHandle: 'BQ' });
    expect(assertionJson({ type: 'public-key', rawId: buf(1), response: { clientDataJSON: buf(2), authenticatorData: buf(3), signature: buf(4), userHandle: null } }).userHandle).toBe(undefined);
    expect(() => assertionJson(null)).toThrow('отменено');
  });

  it('calls navigator.credentials only where supported, and explains browser errors in Russian', async () => {
    let calls = 0;
    const credentials: CredentialsLike = {
      create: async () => {
        calls += 1;
        return { type: 'public-key', rawId: buf(1), response: { clientDataJSON: buf(2), attestationObject: buf(3) } };
      },
      get: async () => {
        calls += 1;
        return { type: 'public-key', rawId: buf(1), response: { clientDataJSON: buf(2), authenticatorData: buf(3), signature: buf(4) } };
      },
    };
    const options = { challenge: 'AQID', rpId: 'localhost', timeout: 1000, userVerification: 'required' as const, allowCredentials: [] };
    await expect(getPasskey({ platform: 'android', credentials, publicKeyCredential: {} }, options)).rejects.toMatchObject({ message: PASSKEYS_WEB_ONLY });
    expect(calls).toBe(0);
    expect((await getPasskey({ platform: 'web', credentials, publicKeyCredential: {}, secureContext: true }, options)).signature).toBe('BA');
    const created = await createPasskey({ platform: 'web', credentials, publicKeyCredential: {}, secureContext: true }, {
      challenge: 'AQID',
      rp: { id: 'localhost', name: 'VeltriX' },
      user: { id: 'BAUG', name: 'a@b.c', displayName: 'A' },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      timeout: 1000,
      attestation: 'none',
      authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
      excludeCredentials: [],
    });
    expect(created.attestationObject).toBe('Aw');
    expect(calls).toBe(2);
    expect(passkeyErrorMessage({ name: 'NotAllowedError' })).toContain('отменено');
    expect(passkeyErrorMessage({ name: 'InvalidStateError' })).toContain('уже добавлен');
    expect(passkeyErrorMessage(new Error('x'))).toContain('Не удалось');
  });
});
