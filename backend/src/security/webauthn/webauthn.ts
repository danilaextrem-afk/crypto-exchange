/**
 * Passkeys: the checks of the WebAuthn Level 2 ceremonies (§7.1 registration, §7.2 authentication)
 * that a relying party performs, as pure functions over bytes. No I/O: the service supplies the
 * expected challenge, the allowed origins, the RP ID and the stored credential.
 *
 * Verified: clientDataJSON (type, challenge, origin from the allow-list, no cross-origin, no token
 * binding), the SHA-256 of the RP ID, the user-presence flag (always), the user-verification flag
 * (when required), the attested credential data (id = the id the browser reported, ES256 / RS256
 * key), and the assertion signature over authenticatorData ‖ SHA-256(clientDataJSON).
 *
 * NOT verified: the attestation statement. Format "none" is accepted as is (with an empty
 * statement, as the format requires); any other format is accepted too but its statement is
 * ignored — the server never claims to know which authenticator model created the credential.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type { CborMap } from './cbor.ts';
import { decodeCbor, decodeCborPrefix, isBytes, isCborMap } from './cbor.ts';
import { parseCoseKey, verifyWithKey } from './cose.ts';

export const FLAG_UP = 0x01;
export const FLAG_UV = 0x04;
export const FLAG_BE = 0x08;
export const FLAG_BS = 0x10;
export const FLAG_AT = 0x40;
export const FLAG_ED = 0x80;

const MAX_CREDENTIAL_ID = 1023;
const MAX_CLIENT_DATA = 4_096;

/** Why a ceremony was refused: short, stable, safe for the audit trail. */
export type WebAuthnFailure =
  | 'client_data'
  | 'type'
  | 'challenge'
  | 'origin'
  | 'cross_origin'
  | 'token_binding'
  | 'attestation_object'
  | 'authenticator_data'
  | 'rp_id'
  | 'user_presence'
  | 'user_verification'
  | 'credential_id'
  | 'public_key'
  | 'signature'
  | 'user_handle';

export class WebAuthnError extends Error {
  readonly reason: WebAuthnFailure;
  constructor(reason: WebAuthnFailure, message: string) {
    super(message);
    this.name = 'WebAuthnError';
    this.reason = reason;
  }
}

export interface AuthenticatorData {
  readonly rpIdHash: Buffer;
  readonly flags: number;
  readonly signCount: number;
  readonly attested: { readonly aaguid: Buffer; readonly credentialId: Buffer; readonly publicKey: CborMap } | null;
  readonly extensions: CborMap | null;
}

export interface RelyingParty {
  readonly rpId: string;
  readonly origins: readonly string[];
  readonly requireUserVerification: boolean;
}

export function sha256(data: Uint8Array | string): Buffer {
  return createHash('sha256').update(data).digest();
}

/** Strict base64url (no padding, no other alphabet): what browsers produce for WebAuthn fields. */
export function fromB64u(text: string, field: WebAuthnFailure): Buffer {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) throw new WebAuthnError(field, `${field} is not base64url`);
  return Buffer.from(text, 'base64url');
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/** authenticatorData (§6.1): every byte must be accounted for. */
export function parseAuthenticatorData(data: Buffer): AuthenticatorData {
  if (data.length < 37) throw new WebAuthnError('authenticator_data', 'authenticatorData is too short');
  const rpIdHash = data.subarray(0, 32);
  const flags = data[32] as number;
  const signCount = data.readUInt32BE(33);
  let offset = 37;
  let attested: AuthenticatorData['attested'] = null;
  let extensions: CborMap | null = null;
  try {
    if ((flags & FLAG_AT) !== 0) {
      if (data.length < offset + 18) throw new WebAuthnError('authenticator_data', 'attested credential data is truncated');
      const aaguid = data.subarray(offset, offset + 16);
      const idLength = data.readUInt16BE(offset + 16);
      offset += 18;
      if (idLength === 0 || idLength > MAX_CREDENTIAL_ID || data.length < offset + idLength) throw new WebAuthnError('authenticator_data', 'credential id length is invalid');
      const credentialId = data.subarray(offset, offset + idLength);
      offset += idLength;
      const key = decodeCborPrefix(data, offset);
      if (!isCborMap(key.value)) throw new WebAuthnError('public_key', 'credential public key is not a map');
      offset = key.end;
      attested = { aaguid: Buffer.from(aaguid), credentialId: Buffer.from(credentialId), publicKey: key.value };
    }
    if ((flags & FLAG_ED) !== 0) {
      const ext = decodeCborPrefix(data, offset);
      if (!isCborMap(ext.value)) throw new WebAuthnError('authenticator_data', 'extensions are not a map');
      offset = ext.end;
      extensions = ext.value;
    }
  } catch (error) {
    if (error instanceof WebAuthnError) throw error;
    throw new WebAuthnError('authenticator_data', 'authenticatorData is malformed');
  }
  if (offset !== data.length) throw new WebAuthnError('authenticator_data', 'trailing bytes in authenticatorData');
  return { rpIdHash: Buffer.from(rpIdHash), flags, signCount, attested, extensions };
}

/** clientDataJSON (§7.1 steps 5–12, §7.2 steps 9–16). Returns its SHA-256. */
export function checkClientData(raw: Buffer, expected: { type: 'webauthn.create' | 'webauthn.get'; challenge: string; origins: readonly string[] }): Buffer {
  if (raw.length === 0 || raw.length > MAX_CLIENT_DATA) throw new WebAuthnError('client_data', 'clientDataJSON has an invalid size');
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    throw new WebAuthnError('client_data', 'clientDataJSON is not JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new WebAuthnError('client_data', 'clientDataJSON is not an object');
  const data = parsed as Record<string, unknown>;
  if (data.type !== expected.type) throw new WebAuthnError('type', 'wrong ceremony type');
  if (typeof data.challenge !== 'string' || !sameBytes(Buffer.from(data.challenge, 'utf8'), Buffer.from(expected.challenge, 'utf8'))) throw new WebAuthnError('challenge', 'challenge does not match');
  if (typeof data.origin !== 'string' || !expected.origins.includes(data.origin)) throw new WebAuthnError('origin', 'origin is not allowed');
  // A credential created or used inside a cross-origin iframe is refused.
  if (data.crossOrigin !== undefined && data.crossOrigin !== false) throw new WebAuthnError('cross_origin', 'cross-origin use is not allowed');
  if (data.topOrigin !== undefined && data.topOrigin !== data.origin) throw new WebAuthnError('cross_origin', 'cross-origin use is not allowed');
  const binding = data.tokenBinding as { status?: unknown } | undefined;
  if (binding !== undefined && binding !== null && binding.status === 'present') throw new WebAuthnError('token_binding', 'token binding is not supported');
  return sha256(raw);
}

/** The challenge field of a clientDataJSON, read without verifying anything (to find the stored challenge). */
export function peekChallenge(raw: Buffer): string | null {
  if (raw.length === 0 || raw.length > MAX_CLIENT_DATA) return null;
  try {
    const parsed = JSON.parse(raw.toString('utf8')) as { challenge?: unknown };
    return typeof parsed.challenge === 'string' && /^[A-Za-z0-9_-]{43}$/.test(parsed.challenge) ? parsed.challenge : null;
  } catch {
    return null;
  }
}

function checkFlags(auth: AuthenticatorData, rp: RelyingParty, requireUv: boolean): void {
  if (!sameBytes(auth.rpIdHash, sha256(rp.rpId))) throw new WebAuthnError('rp_id', 'credential is scoped to another RP ID');
  if ((auth.flags & FLAG_UP) === 0) throw new WebAuthnError('user_presence', 'user presence is required');
  if (requireUv && (auth.flags & FLAG_UV) === 0) throw new WebAuthnError('user_verification', 'user verification is required');
  // BS (backed up) without BE (backup eligible) is invalid (§6.1).
  if ((auth.flags & FLAG_BS) !== 0 && (auth.flags & FLAG_BE) === 0) throw new WebAuthnError('authenticator_data', 'invalid backup flags');
}

export interface RegistrationInput {
  /** base64url credential id as the browser reported it (rawId). */
  readonly id: string;
  readonly clientDataJSON: string;
  readonly attestationObject: string;
}

export interface VerifiedRegistration {
  readonly credentialId: string;
  readonly alg: number;
  readonly spki: Buffer;
  readonly signCount: number;
  readonly aaguid: string;
  readonly attestationFormat: string;
  readonly userVerified: boolean;
  readonly backupEligible: boolean;
}

/** §7.1 for one expected challenge. Throws WebAuthnError on the first failed check. */
export function verifyRegistration(input: RegistrationInput, expectedChallenge: string, rp: RelyingParty): VerifiedRegistration {
  const clientData = fromB64u(input.clientDataJSON, 'client_data');
  checkClientData(clientData, { type: 'webauthn.create', challenge: expectedChallenge, origins: rp.origins });
  let object: CborMap;
  try {
    const decoded = decodeCbor(fromB64u(input.attestationObject, 'attestation_object'));
    if (!isCborMap(decoded)) throw new Error('not a map');
    object = decoded;
  } catch (error) {
    if (error instanceof WebAuthnError) throw error;
    throw new WebAuthnError('attestation_object', 'attestationObject is malformed');
  }
  const fmt = object.get('fmt');
  const attStmt = object.get('attStmt');
  const authDataBytes = object.get('authData');
  if (object.size !== 3 || typeof fmt !== 'string' || !/^[a-z0-9-]{1,32}$/.test(fmt) || !isCborMap(attStmt) || !isBytes(authDataBytes)) {
    throw new WebAuthnError('attestation_object', 'attestationObject must hold fmt, attStmt and authData');
  }
  // "none" carries an empty statement by definition. Other formats: the statement is not verified.
  if (fmt === 'none' && attStmt.size !== 0) throw new WebAuthnError('attestation_object', 'format "none" must have an empty statement');
  const auth = parseAuthenticatorData(Buffer.from(authDataBytes));
  checkFlags(auth, rp, rp.requireUserVerification);
  if (auth.attested === null) throw new WebAuthnError('authenticator_data', 'no attested credential data');
  const reportedId = fromB64u(input.id, 'credential_id');
  if (reportedId.length === 0 || !sameBytes(reportedId, auth.attested.credentialId)) throw new WebAuthnError('credential_id', 'credential id does not match');
  let key;
  try {
    key = parseCoseKey(auth.attested.publicKey);
  } catch {
    throw new WebAuthnError('public_key', 'unsupported or invalid public key');
  }
  return {
    credentialId: auth.attested.credentialId.toString('base64url'),
    alg: key.alg,
    spki: key.spki,
    signCount: auth.signCount,
    aaguid: auth.attested.aaguid.toString('hex'),
    attestationFormat: fmt,
    userVerified: (auth.flags & FLAG_UV) !== 0,
    backupEligible: (auth.flags & FLAG_BE) !== 0,
  };
}

export interface AssertionInput {
  readonly id: string;
  readonly clientDataJSON: string;
  readonly authenticatorData: string;
  readonly signature: string;
  readonly userHandle?: string | undefined;
}

export interface StoredCredential {
  readonly credentialId: string;
  readonly alg: number;
  readonly spki: Buffer;
  readonly userHandle: string;
}

export interface VerifiedAssertion {
  readonly signCount: number;
  readonly userVerified: boolean;
}

/** §7.2 for one expected challenge and the stored credential the id points to. */
export function verifyAssertion(input: AssertionInput, expectedChallenge: string, credential: StoredCredential, rp: RelyingParty, requireUv: boolean): VerifiedAssertion {
  if (input.id !== credential.credentialId) throw new WebAuthnError('credential_id', 'credential id does not match');
  if (input.userHandle !== undefined && input.userHandle !== '' && input.userHandle !== credential.userHandle) throw new WebAuthnError('user_handle', 'user handle does not match');
  const clientData = fromB64u(input.clientDataJSON, 'client_data');
  const clientHash = checkClientData(clientData, { type: 'webauthn.get', challenge: expectedChallenge, origins: rp.origins });
  const authBytes = fromB64u(input.authenticatorData, 'authenticator_data');
  const auth = parseAuthenticatorData(authBytes);
  if (auth.attested !== null) throw new WebAuthnError('authenticator_data', 'an assertion must not carry attested credential data');
  checkFlags(auth, rp, requireUv);
  const signature = fromB64u(input.signature, 'signature');
  if (signature.length === 0 || signature.length > 1_024 || !verifyWithKey(credential.alg, credential.spki, Buffer.concat([authBytes, clientHash]), signature)) {
    throw new WebAuthnError('signature', 'signature is not valid');
  }
  return { signCount: auth.signCount, userVerified: (auth.flags & FLAG_UV) !== 0 };
}

/**
 * §7.2 step 21: a counter that does not grow means the credential may have been cloned. Both zero is
 * normal (many platform authenticators, e.g. synced passkeys, do not keep a counter).
 */
export function counterRegressed(stored: number, received: number): boolean {
  if (stored === 0 && received === 0) return false;
  return received <= stored;
}
