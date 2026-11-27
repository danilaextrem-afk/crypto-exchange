/**
 * Passkeys tests: a software WebAuthn authenticator plus the browser's part of the ceremonies.
 * It builds real bytes — CBOR attestation objects, COSE keys, authenticatorData, clientDataJSON —
 * and signs with a real P-256 (or RSA) key, so the server is tested exactly as a browser would talk to it.
 * Every field can be overridden to produce the broken variants the tests need.
 */
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';

export type CborIn = number | boolean | null | Uint8Array | string | CborIn[] | Map<number | string, CborIn>;

function head(major: number, value: number): Buffer {
  if (value < 24) return Buffer.from([(major << 5) | value]);
  if (value < 0x100) return Buffer.from([(major << 5) | 24, value]);
  if (value < 0x10000) return Buffer.from([(major << 5) | 25, value >> 8, value & 0xff]);
  if (value < 0x1_0000_0000) {
    const b = Buffer.alloc(5);
    b[0] = (major << 5) | 26;
    b.writeUInt32BE(value, 1);
    return b;
  }
  const b = Buffer.alloc(9);
  b[0] = (major << 5) | 27;
  b.writeBigUInt64BE(BigInt(value), 1);
  return b;
}

/** Minimal CBOR encoder (shortest form) for the tests. */
export function cbor(value: CborIn): Buffer {
  if (typeof value === 'number') return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (value === false) return Buffer.from([0xf4]);
  if (value === true) return Buffer.from([0xf5]);
  if (value === null) return Buffer.from([0xf6]);
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'utf8');
    return Buffer.concat([head(3, bytes.length), bytes]);
  }
  if (value instanceof Uint8Array) return Buffer.concat([head(2, value.length), Buffer.from(value)]);
  if (Array.isArray(value)) return Buffer.concat([head(4, value.length), ...value.map(cbor)]);
  const parts: Buffer[] = [head(5, value.size)];
  for (const [k, v] of value) parts.push(cbor(k), cbor(v));
  return Buffer.concat(parts);
}

export const b64u = (bytes: Uint8Array | string): string => Buffer.from(bytes).toString('base64url');
const sha256 = (data: Uint8Array | string): Buffer => createHash('sha256').update(data).digest();

export const UP = 0x01;
export const UV = 0x04;
export const AT = 0x40;

export interface CeremonyOverrides {
  origin?: string;
  rpId?: string;
  type?: string;
  challenge?: string;
  flags?: number;
  signCount?: number;
  crossOrigin?: boolean;
  fmt?: string;
  attStmt?: Map<number | string, CborIn>;
  /** Changes authenticatorData after signing. */
  tamperAuthData?: (data: Buffer) => Buffer;
  tamperSignature?: (sig: Buffer) => Buffer;
  /** Reported credential id (rawId) differs from the attested one. */
  reportedId?: string;
  userHandle?: string;
}

export interface RegistrationJson {
  id: string;
  clientDataJSON: string;
  attestationObject: string;
  transports: string[];
}

export interface AssertionJson {
  id: string;
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
  userHandle?: string;
}

/** One credential on a software authenticator. */
export class SoftAuthenticator {
  readonly credentialId: Buffer;
  readonly alg: -7 | -257;
  private readonly privateKey: KeyObject;
  private readonly cose: Map<number | string, CborIn>;
  signCount: number;
  userHandle: string | null = null;
  origin: string;
  rpId: string;

  constructor(options: { alg?: -7 | -257; origin?: string; rpId?: string; signCount?: number; credentialId?: Buffer } = {}) {
    this.alg = options.alg ?? -7;
    this.origin = options.origin ?? 'http://localhost:8081';
    this.rpId = options.rpId ?? 'localhost';
    this.signCount = options.signCount ?? 0;
    this.credentialId = options.credentialId ?? randomBytes(32);
    if (this.alg === -7) {
      const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
      this.privateKey = privateKey;
      const jwk = publicKey.export({ format: 'jwk' });
      this.cose = new Map<number | string, CborIn>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(jwk.x ?? '', 'base64url')],
        [-3, Buffer.from(jwk.y ?? '', 'base64url')],
      ]);
    } else {
      const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      this.privateKey = privateKey;
      const jwk = publicKey.export({ format: 'jwk' });
      this.cose = new Map<number | string, CborIn>([
        [1, 3],
        [3, -257],
        [-1, Buffer.from(jwk.n ?? '', 'base64url')],
        [-2, Buffer.from(jwk.e ?? '', 'base64url')],
      ]);
    }
  }

  get id(): string {
    return b64u(this.credentialId);
  }

  coseKey(): Map<number | string, CborIn> {
    return new Map(this.cose);
  }

  private clientData(type: string, challenge: string, o: CeremonyOverrides): Buffer {
    return Buffer.from(JSON.stringify({ type: o.type ?? type, challenge: o.challenge ?? challenge, origin: o.origin ?? this.origin, crossOrigin: o.crossOrigin ?? false }), 'utf8');
  }

  authData(flags: number, signCount: number, rpId: string, attested?: { coseKey?: Map<number | string, CborIn> }): Buffer {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(signCount >>> 0);
    const parts = [sha256(rpId), Buffer.from([flags]), count];
    if (attested !== undefined) {
      const len = Buffer.alloc(2);
      len.writeUInt16BE(this.credentialId.length);
      parts.push(Buffer.alloc(16), len, this.credentialId, cbor(attested.coseKey ?? this.cose));
    }
    return Buffer.concat(parts);
  }

  /** navigator.credentials.create() for creation options from the server. */
  create(options: { challenge: string; user?: { id: string } }, o: CeremonyOverrides = {}): RegistrationJson {
    if (options.user !== undefined) this.userHandle = options.user.id;
    const clientData = this.clientData('webauthn.create', options.challenge, o);
    let authData = this.authData((o.flags ?? UP | UV) | AT, o.signCount ?? this.signCount, o.rpId ?? this.rpId, {});
    if (o.tamperAuthData !== undefined) authData = o.tamperAuthData(authData);
    const attestation = cbor(
      new Map<number | string, CborIn>([
        ['fmt', o.fmt ?? 'none'],
        ['attStmt', o.attStmt ?? new Map()],
        ['authData', authData],
      ]),
    );
    return { id: o.reportedId ?? this.id, clientDataJSON: b64u(clientData), attestationObject: b64u(attestation), transports: ['internal', 'hybrid'] };
  }

  /** navigator.credentials.get() for request options from the server. Increments the counter (unless overridden). */
  get(options: { challenge: string }, o: CeremonyOverrides = {}): AssertionJson {
    const clientData = this.clientData('webauthn.get', options.challenge, o);
    if (o.signCount === undefined && this.signCount > 0) this.signCount += 1;
    let authData = this.authData(o.flags ?? UP | UV, o.signCount ?? this.signCount, o.rpId ?? this.rpId);
    const data = Buffer.concat([authData, sha256(clientData)]);
    let signature: Buffer = this.alg === -7 ? sign('sha256', data, { key: this.privateKey, dsaEncoding: 'der' }) : sign('sha256', data, this.privateKey);
    if (o.tamperAuthData !== undefined) authData = o.tamperAuthData(authData);
    if (o.tamperSignature !== undefined) signature = o.tamperSignature(signature);
    const userHandle = o.userHandle ?? this.userHandle ?? undefined;
    return { id: o.reportedId ?? this.id, clientDataJSON: b64u(clientData), authenticatorData: b64u(authData), signature: b64u(signature), ...(userHandle !== undefined ? { userHandle } : {}) };
  }
}
