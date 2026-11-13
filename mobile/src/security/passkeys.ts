/**
 * Passkeys (WebAuthn) in the app.
 *
 * Website (react-native-web): the browser's own navigator.credentials.create / get. The server sends
 * the options with binary fields as base64url; they are turned into ArrayBuffers here, and the
 * browser's answer back into base64url (no library: a few lines below).
 *
 * Android / iOS apps: passkeys need a native credential-manager module that the project does not
 * include (and no dependency is added for it). The apps show «Passkeys доступны в веб-версии» and
 * keep two-factor sign-in with the authenticator-app code. See docs/security/PASSKEYS.md.
 *
 * No React Native import here: the platform is passed in, so the rules are tested in plain Node.
 */
import type {
  PasskeyAssertionJson,
  PasskeyCreationOptionsJson,
  PasskeyRegistrationJson,
  PasskeyRequestOptionsJson,
} from '../api/passkeyTypes';

export const PASSKEYS_WEB_ONLY = 'Passkeys доступны в веб-версии';

const B64U = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export function toBase64Url(data: ArrayBuffer | ArrayBufferView): string {
  const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i] ?? 0;
    const b = bytes[i + 1] ?? 0;
    const c = bytes[i + 2] ?? 0;
    const n = (a << 16) | (b << 8) | c;
    out += B64U.charAt((n >> 18) & 63) + B64U.charAt((n >> 12) & 63);
    if (i + 1 < bytes.length) out += B64U.charAt((n >> 6) & 63);
    if (i + 2 < bytes.length) out += B64U.charAt(n & 63);
  }
  return out;
}

export function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) throw new Error('not base64url');
  const out = new Uint8Array(Math.floor((text.length * 3) / 4));
  let bits = 0;
  let value = 0;
  let index = 0;
  for (const ch of text) {
    value = (value << 6) | B64U.indexOf(ch);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[index++] = (value >> bits) & 0xff;
    }
  }
  return out;
}

/** Minimal shape of the browser objects used here (so the rules can be tested without a browser). */
export interface CredentialsLike {
  create(options: { publicKey: PublicKeyCredentialCreationOptions }): Promise<unknown>;
  get(options: { publicKey: PublicKeyCredentialRequestOptions }): Promise<unknown>;
}

export interface PasskeyEnvironment {
  readonly platform: string;
  readonly credentials?: CredentialsLike | undefined;
  /** window.PublicKeyCredential: the browser implements WebAuthn. */
  readonly publicKeyCredential?: unknown;
  /** window.isSecureContext: WebAuthn only works on https (or http://localhost). */
  readonly secureContext?: boolean | undefined;
}

export type PasskeySupport = 'supported' | 'native-app' | 'unsupported-browser';

export function passkeySupport(env: PasskeyEnvironment): PasskeySupport {
  if (env.platform !== 'web') return 'native-app';
  if (env.secureContext === false || env.credentials === undefined || typeof env.credentials.create !== 'function' || env.publicKeyCredential === undefined) return 'unsupported-browser';
  return 'supported';
}

/** The environment of this page (or of the native app). */
export function currentPasskeyEnvironment(platform: string): PasskeyEnvironment {
  if (platform !== 'web' || typeof navigator === 'undefined') return { platform };
  const w = typeof window === 'undefined' ? undefined : (window as unknown as { PublicKeyCredential?: unknown; isSecureContext?: boolean });
  return { platform, credentials: navigator.credentials as unknown as CredentialsLike | undefined, publicKeyCredential: w?.PublicKeyCredential, secureContext: w?.isSecureContext };
}

export function creationOptions(json: PasskeyCreationOptionsJson): PublicKeyCredentialCreationOptions {
  return {
    challenge: fromBase64Url(json.challenge),
    rp: { id: json.rp.id, name: json.rp.name },
    user: { id: fromBase64Url(json.user.id), name: json.user.name, displayName: json.user.displayName },
    pubKeyCredParams: json.pubKeyCredParams.map((p) => ({ type: p.type, alg: p.alg })),
    timeout: json.timeout,
    attestation: json.attestation,
    authenticatorSelection: { ...json.authenticatorSelection },
    excludeCredentials: json.excludeCredentials.map((c) => ({ type: c.type, id: fromBase64Url(c.id), ...(c.transports ? { transports: [...c.transports] as AuthenticatorTransport[] } : {}) })),
  };
}

export function requestOptions(json: PasskeyRequestOptionsJson): PublicKeyCredentialRequestOptions {
  return {
    challenge: fromBase64Url(json.challenge),
    rpId: json.rpId,
    timeout: json.timeout,
    userVerification: json.userVerification,
    allowCredentials: json.allowCredentials.map((c) => ({ type: c.type, id: fromBase64Url(c.id), ...(c.transports ? { transports: [...c.transports] as AuthenticatorTransport[] } : {}) })),
  };
}

interface CredentialShape {
  readonly rawId: ArrayBuffer;
  readonly type: string;
  readonly response: {
    readonly clientDataJSON: ArrayBuffer;
    readonly attestationObject?: ArrayBuffer;
    readonly authenticatorData?: ArrayBuffer;
    readonly signature?: ArrayBuffer;
    readonly userHandle?: ArrayBuffer | null;
    getTransports?: () => string[];
  };
}

function asCredential(value: unknown): CredentialShape {
  const c = value as CredentialShape | null;
  if (c === null || typeof c !== 'object' || c.type !== 'public-key' || !(c.rawId instanceof ArrayBuffer) || typeof c.response !== 'object') throw new PasskeyCancelled();
  return c;
}

export function registrationJson(value: unknown): PasskeyRegistrationJson {
  const c = asCredential(value);
  if (!(c.response.attestationObject instanceof ArrayBuffer)) throw new Error('not a registration');
  const transports = typeof c.response.getTransports === 'function' ? c.response.getTransports() : [];
  return { id: toBase64Url(c.rawId), clientDataJSON: toBase64Url(c.response.clientDataJSON), attestationObject: toBase64Url(c.response.attestationObject), ...(transports.length > 0 ? { transports } : {}) };
}

export function assertionJson(value: unknown): PasskeyAssertionJson {
  const c = asCredential(value);
  const { authenticatorData, signature, userHandle } = c.response;
  if (!(authenticatorData instanceof ArrayBuffer) || !(signature instanceof ArrayBuffer)) throw new Error('not an assertion');
  return {
    id: toBase64Url(c.rawId),
    clientDataJSON: toBase64Url(c.response.clientDataJSON),
    authenticatorData: toBase64Url(authenticatorData),
    signature: toBase64Url(signature),
    ...(userHandle instanceof ArrayBuffer && userHandle.byteLength > 0 ? { userHandle: toBase64Url(userHandle) } : {}),
  };
}

/** The user closed the browser's window or the browser returned nothing. */
export class PasskeyCancelled extends Error {
  constructor() {
    super('Действие с ключом доступа отменено.');
    this.name = 'PasskeyCancelled';
  }
}

/** Plain-Russian text for what the browser throws (DOMException names). */
export function passkeyErrorMessage(error: unknown): string {
  const name = typeof error === 'object' && error !== null ? String((error as { name?: unknown }).name ?? '') : '';
  switch (name) {
    case 'PasskeyCancelled':
    case 'NotAllowedError':
    case 'AbortError':
      return 'Действие с ключом доступа отменено или время вышло. Попробуйте ещё раз.';
    case 'InvalidStateError':
      return 'Этот ключ доступа уже добавлен к аккаунту.';
    case 'SecurityError':
      return 'Браузер не разрешил ключ доступа для этого адреса сайта. Откройте сайт по https.';
    case 'NotSupportedError':
      return 'Этот браузер или устройство не поддерживает ключи доступа.';
    default:
      return 'Не удалось выполнить действие с ключом доступа.';
  }
}

export function isBrowserPasskeyError(error: unknown): boolean {
  const name = typeof error === 'object' && error !== null ? String((error as { name?: unknown }).name ?? '') : '';
  return ['PasskeyCancelled', 'NotAllowedError', 'AbortError', 'InvalidStateError', 'SecurityError', 'NotSupportedError'].includes(name);
}

/** navigator.credentials.create for the server's options → what POST /v1/me/passkeys expects. */
export async function createPasskey(env: PasskeyEnvironment, json: PasskeyCreationOptionsJson): Promise<PasskeyRegistrationJson> {
  if (passkeySupport(env) !== 'supported' || env.credentials === undefined) throw new Error(PASSKEYS_WEB_ONLY);
  return registrationJson(await env.credentials.create({ publicKey: creationOptions(json) }));
}

/** navigator.credentials.get for the server's options → what the sign-in routes expect. */
export async function getPasskey(env: PasskeyEnvironment, json: PasskeyRequestOptionsJson): Promise<PasskeyAssertionJson> {
  if (passkeySupport(env) !== 'supported' || env.credentials === undefined) throw new Error(PASSKEYS_WEB_ONLY);
  return assertionJson(await env.credentials.get({ publicKey: requestOptions(json) }));
}
