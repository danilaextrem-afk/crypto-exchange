/**
 * Passkeys: a minimal, strict CBOR decoder (RFC 8949) for what WebAuthn sends — the attestation
 * object, COSE public keys and authenticator extensions. Only the subset those use is accepted:
 *
 *   unsigned and negative integers (up to 2^53 - 1), byte strings, UTF-8 text strings, arrays, maps
 *   with integer or text keys, and the simple values false / true / null.
 *
 * Refused: tags, floats, undefined, other simple values, indefinite lengths, reserved additional
 * information, invalid UTF-8, duplicate map keys, nesting deeper than `maxDepth`, containers with
 * more than `maxItems` entries, inputs longer than `maxBytes`, and (in `decodeCbor`) trailing bytes.
 * Every length is checked against the remaining input before anything is allocated.
 *
 * Not checked: the canonical (shortest) encoding of integers and lengths. Browsers re-encode some
 * attestation objects, so a non-shortest form is not a sign of tampering; the bytes that are signed
 * (authenticatorData, clientDataJSON) are verified as bytes, never re-encoded.
 */

export type CborValue = number | boolean | null | Uint8Array | string | CborValue[] | CborMap;
export type CborMap = Map<number | string, CborValue>;

export interface CborLimits {
  readonly maxDepth: number;
  readonly maxItems: number;
  readonly maxBytes: number;
}

export const DEFAULT_CBOR_LIMITS: CborLimits = { maxDepth: 8, maxItems: 64, maxBytes: 16_384 };

export class CborError extends Error {
  constructor(message: string) {
    super(`CBOR: ${message}`);
    this.name = 'CborError';
  }
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

class Cursor {
  readonly bytes: Uint8Array;
  readonly limits: CborLimits;
  offset: number;

  constructor(bytes: Uint8Array, offset: number, limits: CborLimits) {
    this.bytes = bytes;
    this.offset = offset;
    this.limits = limits;
  }

  need(n: number): void {
    if (n < 0 || this.offset + n > this.bytes.length) throw new CborError('unexpected end of input');
  }

  byte(): number {
    this.need(1);
    const value = this.bytes[this.offset] as number;
    this.offset += 1;
    return value;
  }

  take(n: number): Uint8Array {
    this.need(n);
    const out = this.bytes.slice(this.offset, this.offset + n);
    this.offset += n;
    return out;
  }

  /** The argument of a head: the value of the additional information (0–27). */
  argument(info: number): number {
    if (info < 24) return info;
    if (info === 24) return this.byte();
    if (info === 25) return (this.byte() << 8) | this.byte();
    if (info === 26) return ((this.byte() << 24) >>> 0) + (this.byte() << 16) + (this.byte() << 8) + this.byte();
    if (info === 27) {
      const high = ((this.byte() << 24) >>> 0) + (this.byte() << 16) + (this.byte() << 8) + this.byte();
      const low = ((this.byte() << 24) >>> 0) + (this.byte() << 16) + (this.byte() << 8) + this.byte();
      // 2^53 - 1 is the largest integer a JavaScript number holds exactly.
      if (high > 0x1f_ffff) throw new CborError('integer too large');
      return high * 0x1_0000_0000 + low;
    }
    if (info === 31) throw new CborError('indefinite lengths are not accepted');
    throw new CborError('reserved additional information');
  }
}

function readItem(cursor: Cursor, depth: number): CborValue {
  if (depth > cursor.limits.maxDepth) throw new CborError('nested too deeply');
  const head = cursor.byte();
  const major = head >> 5;
  const info = head & 0x1f;
  switch (major) {
    case 0:
      return cursor.argument(info);
    case 1:
      return -1 - cursor.argument(info);
    case 2:
      return cursor.take(cursor.argument(info));
    case 3:
      try {
        return utf8.decode(cursor.take(cursor.argument(info)));
      } catch (error) {
        if (error instanceof CborError) throw error;
        throw new CborError('text is not valid UTF-8');
      }
    case 4: {
      const count = cursor.argument(info);
      if (count > cursor.limits.maxItems) throw new CborError('array too long');
      // Every item takes at least one byte: a length larger than what is left is refused before the loop.
      cursor.need(count);
      const items: CborValue[] = [];
      for (let i = 0; i < count; i += 1) items.push(readItem(cursor, depth + 1));
      return items;
    }
    case 5: {
      const count = cursor.argument(info);
      if (count > cursor.limits.maxItems) throw new CborError('map too long');
      cursor.need(count * 2);
      const map: CborMap = new Map();
      for (let i = 0; i < count; i += 1) {
        const key = readItem(cursor, depth + 1);
        if (typeof key !== 'number' && typeof key !== 'string') throw new CborError('map keys must be integers or text');
        if (map.has(key)) throw new CborError('duplicate map key');
        map.set(key, readItem(cursor, depth + 1));
      }
      return map;
    }
    case 6:
      throw new CborError('tags are not accepted');
    default: {
      // Major type 7: only false (20), true (21) and null (22).
      if (info === 20) return false;
      if (info === 21) return true;
      if (info === 22) return null;
      throw new CborError('floats and other simple values are not accepted');
    }
  }
}

/** Decodes one item that must span the whole input (no trailing bytes). */
export function decodeCbor(bytes: Uint8Array, limits: CborLimits = DEFAULT_CBOR_LIMITS): CborValue {
  if (bytes.length > limits.maxBytes) throw new CborError('input too long');
  const { value, end } = decodeCborPrefix(bytes, 0, limits);
  if (end !== bytes.length) throw new CborError('trailing bytes after the item');
  return value;
}

/** Decodes one item starting at `offset`; returns it and where it ended (for data that follows it). */
export function decodeCborPrefix(bytes: Uint8Array, offset: number, limits: CborLimits = DEFAULT_CBOR_LIMITS): { value: CborValue; end: number } {
  if (bytes.length > limits.maxBytes) throw new CborError('input too long');
  const cursor = new Cursor(bytes, offset, limits);
  const value = readItem(cursor, 0);
  return { value, end: cursor.offset };
}

export function isCborMap(value: CborValue | undefined): value is CborMap {
  return value instanceof Map;
}

export function isBytes(value: CborValue | undefined): value is Uint8Array {
  return value instanceof Uint8Array;
}
