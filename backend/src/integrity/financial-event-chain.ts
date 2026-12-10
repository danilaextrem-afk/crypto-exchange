/**
 * Tamper-evident, append-only chain of financial events, with externally signed checkpoints.
 *
 * SANDBOX / OFFLINE ONLY. A pure core over an in-memory port: no database, no network, no keys of its
 * own, not wired into the app. Persisting it (a table, a migration, an off-site copy) is a separate
 * step that must be agreed on GitHub with the owners of accounting and migrations.
 *
 * What it detects: a changed, inserted, removed or reordered entry, a fork, a duplicated event id,
 * and, given a signed checkpoint, a truncated tail or a chain that was rewritten and re-hashed after
 * the checkpoint was taken.
 *
 * What it cannot detect on its own: a rewrite of the WHOLE chain together with every checkpoint by
 * someone who holds the signing key, or truncation back to a point before the newest checkpoint that
 * the verifier does not have. That is why checkpoints are signed by a signer outside the server
 * ({@link CheckpointSigner}) and should be copied to places the server cannot write to.
 */

import { createHash, createPublicKey, verify as edVerify } from 'node:crypto';

const VERSION = 'VXFEC/1';
const HEX_64 = /^[0-9a-f]{64}$/;
const HEX_SIGNATURE = /^[0-9a-f]{128}$/;
const KIND = /^[a-z][a-z0-9_.]{0,63}$/;
const MAX_EVENT_ID = 128;
const MAX_PAYLOAD_BYTES = 16 * 1024;
const MAX_DEPTH = 8;

export type JsonValue = string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue };

export type ChainErrorCode = 'INVALID_EVENT' | 'EVENT_ID_CONFLICT' | 'STORE_INCONSISTENT' | 'CLOCK_REGRESSION';

export class FinancialEventChainError extends Error {
  readonly code: ChainErrorCode;
  constructor(code: ChainErrorCode, message: string) {
    super(message);
    this.name = 'FinancialEventChainError';
    this.code = code;
  }
}

export interface ChainEntry {
  /** 1-based position. */
  readonly seq: number;
  readonly prevHash: string;
  readonly at: number;
  /** Caller-chosen idempotency key: the same real-world event always carries the same id. */
  readonly eventId: string;
  readonly kind: string;
  /** Canonical JSON text of the payload; hashed as-is. Money is carried as strings, never floats. */
  readonly payload: string;
  readonly hash: string;
}

/** Append-only storage port. Implementations must persist `append` atomically and never edit entries. */
export interface ChainStore {
  length(): number;
  at(seq: number): ChainEntry | undefined;
  append(entry: ChainEntry): void;
}

export class InMemoryChainStore implements ChainStore {
  private readonly entries: ChainEntry[] = [];
  length(): number {
    return this.entries.length;
  }
  at(seq: number): ChainEntry | undefined {
    return this.entries[seq - 1];
  }
  append(entry: ChainEntry): void {
    if (entry.seq !== this.entries.length + 1) throw new FinancialEventChainError('STORE_INCONSISTENT', 'non-contiguous append');
    this.entries.push(entry);
  }
  all(): readonly ChainEntry[] {
    return this.entries;
  }
}

/** Signs checkpoint bytes. In production this lives OUTSIDE the trading server (HSM, separate service). */
export interface CheckpointSigner {
  sign(message: Uint8Array): Uint8Array;
}

export interface Checkpoint {
  readonly chainId: string;
  readonly seq: number;
  readonly head: string;
  /** Hex Ed25519 signature over {@link checkpointMessage}. */
  readonly signature: string;
}

export type AppendResult = { readonly entry: ChainEntry; readonly duplicate: boolean };

// ---------------------------------------------------------------------------------------------
// canonical form and hashing
// ---------------------------------------------------------------------------------------------

function canonical(value: JsonValue, depth = 0): string {
  if (depth > MAX_DEPTH) throw new FinancialEventChainError('INVALID_EVENT', 'payload nested too deeply');
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    // Floats are refused so that money cannot silently lose precision; amounts are decimal strings.
    if (!Number.isSafeInteger(value)) throw new FinancialEventChainError('INVALID_EVENT', 'only safe integers are allowed as numbers');
    return String(value);
  }
  if (Array.isArray(value)) return `[${Array.from(value, (v: JsonValue) => canonical(v, depth + 1)).join(',')}]`;
  if (typeof value === 'object') {
    const record = value as { readonly [key: string]: JsonValue };
    const keys = Object.keys(record).sort();
    return `{${keys
      .map((k) => {
        const v = record[k];
        if (v === undefined) throw new FinancialEventChainError('INVALID_EVENT', 'undefined is not a JSON value');
        return `${JSON.stringify(k)}:${canonical(v, depth + 1)}`;
      })
      .join(',')}}`;
  }
  throw new FinancialEventChainError('INVALID_EVENT', 'unsupported value');
}

function field(h: ReturnType<typeof createHash>, value: string | number): void {
  const bytes = Buffer.from(String(value), 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(bytes.length);
  h.update(len);
  h.update(bytes);
}

/** Hash of one entry. Exported so independent verifiers and tests can recompute it. */
export function entryHash(chainId: string, e: Omit<ChainEntry, 'hash'>): string {
  const h = createHash('sha256');
  for (const part of [`${VERSION}/entry`, chainId, e.seq, e.prevHash, e.at, e.eventId, e.kind, e.payload]) field(h, part);
  return h.digest('hex');
}

/** The hash a chain starts from. Binds the chain id so entries cannot be moved between chains. */
export function genesisHash(chainId: string): string {
  const h = createHash('sha256');
  field(h, `${VERSION}/genesis`);
  field(h, chainId);
  return h.digest('hex');
}

export function checkpointMessage(chainId: string, seq: number, head: string): Buffer {
  const h = createHash('sha256');
  for (const part of [`${VERSION}/checkpoint`, chainId, seq, head]) field(h, part);
  return h.digest();
}

// ---------------------------------------------------------------------------------------------
// writer
// ---------------------------------------------------------------------------------------------

export class FinancialEventChain {
  readonly chainId: string;
  private readonly store: ChainStore;
  private readonly now: () => number;
  /** Event id -> seq. Rebuilt from the store on construction, so a restart cannot re-admit an event. */
  private readonly byEventId = new Map<string, number>();

  constructor(options: { chainId: string; store: ChainStore; now: () => number; verify?: VerifyOptions }) {
    if (typeof options.chainId !== 'string' || options.chainId.length === 0 || options.chainId.length > 128) {
      throw new FinancialEventChainError('INVALID_EVENT', 'chain id must be set');
    }
    this.chainId = options.chainId;
    this.store = options.store;
    this.now = options.now;
    // Refuse to continue on top of a store that is already broken: appending would hide the damage.
    const entries = this.entries();
    const existing = verifyChain(this.chainId, entries, options.verify);
    if (!existing.ok) throw new FinancialEventChainError('STORE_INCONSISTENT', `store fails verification at seq ${existing.seq}: ${existing.reason}`);
    for (const e of entries) this.byEventId.set(e.eventId, e.seq);
  }

  private entries(): ChainEntry[] {
    const out: ChainEntry[] = [];
    for (let seq = 1; seq <= this.store.length(); seq++) {
      const e = this.store.at(seq);
      if (e === undefined) throw new FinancialEventChainError('STORE_INCONSISTENT', `missing entry ${seq}`);
      out.push(e);
    }
    return out;
  }

  head(): { readonly seq: number; readonly hash: string } {
    const last = this.store.at(this.store.length());
    return last === undefined ? { seq: 0, hash: genesisHash(this.chainId) } : { seq: last.seq, hash: last.hash };
  }

  /**
   * Record an event once. Repeating the same event id with the same content returns the original entry
   * (`duplicate: true`) and writes nothing, so replays and retries cannot double-apply a credit or a
   * debit. The same id with different content is refused: it would be a conflicting second version.
   */
  append(eventId: string, kind: string, payload: JsonValue): AppendResult {
    if (typeof eventId !== 'string' || eventId.length === 0 || eventId.length > MAX_EVENT_ID) {
      throw new FinancialEventChainError('INVALID_EVENT', 'bad event id');
    }
    if (typeof kind !== 'string' || !KIND.test(kind)) {
      throw new FinancialEventChainError('INVALID_EVENT', 'bad event kind');
    }
    const text = canonical(payload);
    if (Buffer.byteLength(text, 'utf8') > MAX_PAYLOAD_BYTES) throw new FinancialEventChainError('INVALID_EVENT', 'payload too large');

    const known = this.byEventId.get(eventId);
    if (known !== undefined) {
      const prior = this.store.at(known) as ChainEntry;
      if (prior.kind === kind && prior.payload === text) return { entry: prior, duplicate: true };
      throw new FinancialEventChainError('EVENT_ID_CONFLICT', 'event id already recorded with different content');
    }

    const head = this.head();
    const at = this.now();
    if (!Number.isSafeInteger(at) || at < 0) throw new FinancialEventChainError('INVALID_EVENT', 'bad timestamp');
    const last = this.store.at(head.seq);
    if (last !== undefined && at < last.at) throw new FinancialEventChainError('CLOCK_REGRESSION', 'time went backwards');
    const unsigned = { seq: head.seq + 1, prevHash: head.hash, at, eventId, kind, payload: text };
    const entry: ChainEntry = { ...unsigned, hash: entryHash(this.chainId, unsigned) };
    this.store.append(entry);
    this.byEventId.set(eventId, entry.seq);
    return { entry, duplicate: false };
  }

  /** Ask the external signer to seal the current head. The signer, not this class, holds the key. */
  checkpoint(signer: CheckpointSigner): Checkpoint {
    const head = this.head();
    const signature = Buffer.from(signer.sign(checkpointMessage(this.chainId, head.seq, head.hash))).toString('hex');
    return { chainId: this.chainId, seq: head.seq, head: head.hash, signature };
  }
}

// ---------------------------------------------------------------------------------------------
// verifier (independent of the writer: needs only the entries and, optionally, checkpoints)
// ---------------------------------------------------------------------------------------------

export type VerifyResult =
  | { readonly ok: true; readonly length: number; readonly head: string }
  | {
      readonly ok: false;
      /** First position where verification failed (0 for problems about the chain as a whole). */
      readonly seq: number;
      readonly reason:
        | 'BAD_SEQUENCE'
        | 'BAD_PREV_HASH'
        | 'BAD_HASH'
        | 'MALFORMED'
        | 'DUPLICATE_EVENT_ID'
        | 'TIME_REGRESSION'
        | 'BAD_CHECKPOINT_SIGNATURE'
        | 'CHECKPOINT_CHAIN_MISMATCH'
        | 'TRUNCATED'
        | 'CHECKPOINT_HEAD_MISMATCH';
    };

export interface VerifyOptions {
  /** Checkpoints previously sealed by the external signer, and its Ed25519 public key (PEM/SPKI). */
  readonly checkpoints?: readonly Checkpoint[];
  readonly publicKeyPem?: string;
}

/**
 * Verify a whole chain. Walks every entry from the genesis; with checkpoints it also proves that the
 * chain still contains the exact history that was sealed (so a shortened or re-hashed tail is caught).
 */
export function verifyChain(chainId: string, entries: readonly ChainEntry[], options: VerifyOptions = {}): VerifyResult {
  const fail = (seq: number, reason: Extract<VerifyResult, { ok: false }>['reason']): VerifyResult => ({ ok: false, seq, reason });
  let prev = genesisHash(chainId);
  let lastAt = 0;
  const ids = new Set<string>();
  const hashAt: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i] as ChainEntry;
    const expectedSeq = i + 1;
    if (
      typeof e !== 'object' || e === null || typeof e.eventId !== 'string' || e.eventId.length === 0 || e.eventId.length > MAX_EVENT_ID ||
      typeof e.kind !== 'string' || !KIND.test(e.kind) || typeof e.payload !== 'string' || Buffer.byteLength(e.payload, 'utf8') > MAX_PAYLOAD_BYTES ||
      !Number.isSafeInteger(e.at) || !HEX_64.test(String(e.hash)) || !HEX_64.test(String(e.prevHash))
    ) {
      return fail(expectedSeq, 'MALFORMED');
    }
    if (e.seq !== expectedSeq) return fail(expectedSeq, 'BAD_SEQUENCE');
    if (e.prevHash !== prev) return fail(expectedSeq, 'BAD_PREV_HASH');
    if (entryHash(chainId, e) !== e.hash) return fail(expectedSeq, 'BAD_HASH');
    try {
      if (canonical(JSON.parse(e.payload) as JsonValue) !== e.payload) return fail(expectedSeq, 'MALFORMED');
    } catch {
      return fail(expectedSeq, 'MALFORMED');
    }
    if (ids.has(e.eventId)) return fail(expectedSeq, 'DUPLICATE_EVENT_ID');
    ids.add(e.eventId);
    if (e.at < lastAt) return fail(expectedSeq, 'TIME_REGRESSION');
    lastAt = e.at;
    prev = e.hash;
    hashAt.push(e.hash);
  }

  if (options.checkpoints !== undefined && options.checkpoints.length > 0) {
    if (options.publicKeyPem === undefined) return fail(0, 'BAD_CHECKPOINT_SIGNATURE');
    let key;
    try {
      key = createPublicKey(options.publicKeyPem);
    } catch {
      return fail(0, 'BAD_CHECKPOINT_SIGNATURE');
    }
    if (key.asymmetricKeyType !== 'ed25519') return fail(0, 'BAD_CHECKPOINT_SIGNATURE');
    for (const cp of options.checkpoints) {
      if (cp.chainId !== chainId) return fail(cp.seq, 'CHECKPOINT_CHAIN_MISMATCH');
      let valid = false;
      try {
        valid = HEX_64.test(cp.head) && HEX_SIGNATURE.test(cp.signature) && Number.isSafeInteger(cp.seq) &&
          cp.seq >= 0 && edVerify(null, checkpointMessage(cp.chainId, cp.seq, cp.head), key, Buffer.from(cp.signature, 'hex'));
      } catch {
        valid = false;
      }
      if (!valid) return fail(cp.seq, 'BAD_CHECKPOINT_SIGNATURE');
      if (cp.seq > entries.length) return fail(cp.seq, 'TRUNCATED');
      const expected = cp.seq === 0 ? genesisHash(chainId) : hashAt[cp.seq - 1];
      if (expected !== cp.head) return fail(cp.seq, 'CHECKPOINT_HEAD_MISMATCH');
    }
  }
  return { ok: true, length: entries.length, head: prev };
}

/**
 * Replay a verified chain through a reducer. Refuses to run on a chain that fails verification, so a
 * recovery can never apply tampered history, and applies each event id exactly once by construction.
 */
export function replay<S>(chainId: string, entries: readonly ChainEntry[], initial: S, reducer: (state: S, entry: ChainEntry, payload: JsonValue) => S, options: VerifyOptions = {}): S {
  const result = verifyChain(chainId, entries, options);
  if (!result.ok) throw new FinancialEventChainError('STORE_INCONSISTENT', `refusing to replay: ${result.reason} at seq ${result.seq}`);
  let state = initial;
  for (const entry of entries) state = reducer(state, entry, JSON.parse(entry.payload) as JsonValue);
  return state;
}
