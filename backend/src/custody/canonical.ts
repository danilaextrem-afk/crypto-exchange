/**
 * Canonical encoding and standard primitives for the custody modules.
 *
 * Nothing here is a new cryptographic construction: hashing is SHA-256 and signatures are Ed25519, both
 * from `node:crypto`. This file only fixes ONE unambiguous byte encoding so that independent verifiers
 * hash and sign exactly the same bytes.
 */
import { createHash, createPublicKey, verify } from 'node:crypto';

export const ZERO_HASH = '0'.repeat(64);

/** JSON with sorted object keys and no insignificant whitespace. Rejects values JSON cannot carry exactly. */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isSafeInteger(value)) throw new RangeError('Only safe integers may appear in canonical JSON');
      return String(value);
    case 'object': {
      if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
      return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
    }
    default:
      throw new TypeError('Value cannot be encoded as canonical JSON');
  }
}

export function sha256Hex(...parts: string[]): string {
  const hash = createHash('sha256');
  for (const part of parts) {
    // Length-prefix every part so ('ab','c') and ('a','bc') never collide.
    hash.update(`${Buffer.byteLength(part)}:`);
    hash.update(part);
  }
  return hash.digest('hex');
}

export const isHash = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

/** A base64 SPKI DER Ed25519 public key. Any other key type is refused. */
export function isEd25519PublicKey(base64Der: unknown): base64Der is string {
  if (typeof base64Der !== 'string' || base64Der.length === 0 || base64Der.length > 256) return false;
  try {
    return createPublicKey({ key: Buffer.from(base64Der, 'base64'), format: 'der', type: 'spki' }).asymmetricKeyType === 'ed25519';
  } catch {
    return false;
  }
}

/** Verifies an Ed25519 signature (base64) over a UTF-8 message. Any malformed input is simply `false`. */
export function verifyEd25519(publicKeyBase64Der: string, message: string, signatureBase64: string): boolean {
  try {
    if (!isEd25519PublicKey(publicKeyBase64Der)) return false;
    const signature = Buffer.from(signatureBase64, 'base64');
    if (signature.length !== 64 || signature.toString('base64') !== signatureBase64) return false;
    const key = createPublicKey({ key: Buffer.from(publicKeyBase64Der, 'base64'), format: 'der', type: 'spki' });
    return verify(null, Buffer.from(message, 'utf8'), key, signature);
  } catch {
    return false;
  }
}
