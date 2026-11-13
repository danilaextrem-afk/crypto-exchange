/**
 * Passkeys: COSE public keys (RFC 9052/9053) as WebAuthn authenticators send them, turned into
 * node:crypto keys. Two algorithms are accepted, the ones the server asks for:
 *
 *   ES256  (alg -7):   kty 2 (EC2), crv 1 (P-256), 32-byte x and y — signatures are DER ECDSA
 *   RS256  (alg -257): kty 3 (RSA), modulus of 2048–4096 bits, PKCS#1 v1.5 with SHA-256
 *
 * Anything else (other curves, EdDSA, PS256, missing or extra-length coordinates, a point that is
 * not on the curve) is refused. The key is stored as SPKI DER, so it is parsed once, at registration.
 */
import { createPublicKey, verify as verifySignature } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import type { CborMap } from './cbor.ts';
import { isBytes } from './cbor.ts';

export const COSE_ES256 = -7;
export const COSE_RS256 = -257;
export const SUPPORTED_ALGORITHMS: readonly number[] = [COSE_ES256, COSE_RS256];

export class CoseError extends Error {
  constructor(message: string) {
    super(`COSE: ${message}`);
    this.name = 'CoseError';
  }
}

export interface ParsedPublicKey {
  readonly alg: number;
  /** SubjectPublicKeyInfo, DER. */
  readonly spki: Buffer;
}

function b64u(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

/** COSE_Key map → algorithm and SPKI DER. */
export function parseCoseKey(map: CborMap): ParsedPublicKey {
  const kty = map.get(1);
  const alg = map.get(3);
  if (typeof alg !== 'number' || !SUPPORTED_ALGORITHMS.includes(alg)) throw new CoseError('unsupported algorithm');
  let key: KeyObject;
  try {
    if (alg === COSE_ES256) {
      const crv = map.get(-1);
      const x = map.get(-2);
      const y = map.get(-3);
      if (kty !== 2 || crv !== 1 || !isBytes(x) || !isBytes(y) || x.length !== 32 || y.length !== 32) throw new CoseError('not a P-256 key');
      // node:crypto checks that the point lies on the curve when it imports the JWK.
      key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(x), y: b64u(y) }, format: 'jwk' });
    } else {
      const n = map.get(-1);
      const e = map.get(-2);
      if (kty !== 3 || !isBytes(n) || !isBytes(e) || e.length === 0 || e.length > 8) throw new CoseError('not an RSA key');
      key = createPublicKey({ key: { kty: 'RSA', n: b64u(n), e: b64u(e) }, format: 'jwk' });
      const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
      if (bits < 2048 || bits > 4096) throw new CoseError('RSA modulus must be 2048–4096 bits');
    }
  } catch (error) {
    if (error instanceof CoseError) throw error;
    throw new CoseError('the key could not be imported');
  }
  return { alg, spki: key.export({ type: 'spki', format: 'der' }) };
}

/** Verifies a WebAuthn assertion signature with a stored key. Never throws for a bad signature. */
export function verifyWithKey(alg: number, spki: Buffer, data: Buffer, signature: Buffer): boolean {
  try {
    const key = createPublicKey({ key: spki, format: 'der', type: 'spki' });
    if (alg === COSE_ES256) return verifySignature('sha256', data, { key, dsaEncoding: 'der' }, signature);
    if (alg === COSE_RS256) return verifySignature('sha256', data, key, signature);
    return false;
  } catch {
    return false;
  }
}
