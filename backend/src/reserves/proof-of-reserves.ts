/**
 * Proof of Reserves, liabilities side: a Merkle SUM tree over customer balances for one asset at one
 * reconciliation checkpoint, plus an assessment that compares the proven total with the reserves.
 *
 * SANDBOX / OFFLINE ONLY. Pure functions over in-memory data: no network, no keys, no I/O, not wired
 * into the app. It is a verification building block, not an audit and not a custody system.
 *
 * What a user can check with {@link verifyInclusion}: "my balance was counted in a tree whose
 * published total is T". What nobody can check from this module alone: that the reserves exist and
 * are controlled by the operator, or that no account was left out (see {@link PROOF_LIMITATIONS}).
 *
 * Design, each point closes a known weakness of naive proof-of-reserves trees:
 * - every hash is domain separated (`leaf`, `node`, `empty`, `id`, `ctx`) and length prefixed, so a
 *   node can never be presented as a leaf and fields cannot be shifted into each other;
 * - every hash is bound to a context (asset, decimals, checkpoint), so a proof cannot be moved to
 *   another asset or another snapshot;
 * - node hashes commit to BOTH child sums, and the verifier rejects any negative or oversized sum on
 *   the path, so a malicious sibling cannot "cancel out" another customer's balance;
 * - the published root commits to the leaf count, and the verifier requires the exact path length,
 *   so a truncated path cannot stand in for a leaf;
 * - the account id never appears in the tree: leaves use a per-account secret nonce handed to that
 *   account only, so the public root and the sibling hashes reveal no account identifiers.
 */

import { createHash, randomBytes } from 'node:crypto';
import { Decimal } from '../common/decimal.ts';

const VERSION = 'VXPOR/1';
/** Sums are encoded in 16 bytes; every partial and total sum must stay below this bound. */
const MAX_SUM = (1n << 120n) - 1n;
const MAX_LEAVES = 1 << 24;
const MIN_NONCE_BYTES = 16;
const HEX_64 = /^[0-9a-f]{64}$/;

export type ProofFailure =
  | 'INVALID_INPUT'
  | 'DUPLICATE_ACCOUNT'
  | 'NEGATIVE_BALANCE'
  | 'NOT_REPRESENTABLE'
  | 'SUM_OVERFLOW'
  | 'TOO_MANY_LEAVES'
  | 'WEAK_NONCE';

export class ProofOfReservesError extends Error {
  readonly code: ProofFailure;
  constructor(code: ProofFailure, message: string) {
    super(message);
    this.name = 'ProofOfReservesError';
    this.code = code;
  }
}

export interface LiabilityEntry {
  readonly accountId: string;
  /** Customer balance owed in this asset. Must be non-negative and exact at `decimals`. */
  readonly balance: Decimal;
}

export interface TreeContext {
  readonly asset: string;
  /** Atomic-unit precision of the asset (8 for BTC, 6 for USDT on most networks, ...). */
  readonly decimals: number;
  /** Reconciliation checkpoint the balances were taken at. */
  readonly checkpoint: string;
}

export interface BuildOptions {
  /** Returns the secret nonce of an account (at least 16 bytes). Default: fresh random 32 bytes. */
  readonly nonceFor?: (accountId: string) => Uint8Array;
}

/** The publishable commitment. Contains no account identifiers and no individual balances. */
export interface PublishedRoot extends TreeContext {
  readonly rootHash: string;
  /** Total customer liabilities, canonical decimal string. */
  readonly totalLiabilities: string;
  readonly leafCount: number;
  /** SHA-256 over every field above: a short fingerprint to publish or sign out of band. */
  readonly digest: string;
}

export interface PathStep {
  /** Hash of the sibling subtree. */
  readonly hash: string;
  /** Sum of the sibling subtree in atomic units, base-10 string. */
  readonly sum: string;
  /** Which side the sibling is on. */
  readonly side: 'L' | 'R';
}

/** What the operator hands to one account: enough to verify inclusion, and nothing about others. */
export interface InclusionProof {
  readonly nonce: string; // hex
  readonly path: readonly PathStep[];
}

export interface LiabilityTree {
  readonly root: PublishedRoot;
  /** Proof for an account, or `undefined` if the account is not in the tree. */
  proofFor(accountId: string): InclusionProof | undefined;
}

export type InclusionResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason:
        | 'MALFORMED'
        | 'CONTEXT_MISMATCH'
        | 'DIGEST_MISMATCH'
        | 'WRONG_PATH_LENGTH'
        | 'INVALID_SUM'
        | 'ROOT_MISMATCH';
    };

// ---------------------------------------------------------------------------------------------
// hashing
// ---------------------------------------------------------------------------------------------

function sha256(tag: string, ...parts: readonly Uint8Array[]): Buffer {
  const h = createHash('sha256');
  const prefixed = (bytes: Uint8Array): void => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(bytes.length);
    h.update(len);
    h.update(bytes);
  };
  prefixed(Buffer.from(`${VERSION}/${tag}`, 'utf8'));
  for (const part of parts) prefixed(part);
  return h.digest();
}

const utf8 = (s: string): Buffer => Buffer.from(s, 'utf8');

function sumBytes(value: bigint): Buffer {
  const out = Buffer.alloc(16);
  out.writeBigUInt64BE(value >> 64n, 0);
  out.writeBigUInt64BE(value & 0xffffffffffffffffn, 8);
  return out;
}

function contextHash(ctx: TreeContext): Buffer {
  const decimals = Buffer.alloc(4);
  decimals.writeUInt32BE(ctx.decimals);
  return sha256('ctx', utf8(ctx.asset), decimals, utf8(ctx.checkpoint));
}

function leafId(accountId: string, nonce: Uint8Array, ctx: Buffer): Buffer {
  return sha256('id', ctx, utf8(accountId), nonce);
}

function leafHash(id: Buffer, sum: bigint, ctx: Buffer): Buffer {
  return sha256('leaf', ctx, id, sumBytes(sum));
}

function nodeHash(left: Hashed, right: Hashed, ctx: Buffer): Buffer {
  return sha256('node', ctx, sumBytes(left.sum), left.hash, sumBytes(right.sum), right.hash);
}

interface Hashed {
  readonly hash: Buffer;
  readonly sum: bigint;
}

function emptyNode(ctx: Buffer): Hashed {
  return { hash: sha256('empty', ctx), sum: 0n };
}

function digestOf(root: Omit<PublishedRoot, 'digest'>): string {
  const decimals = Buffer.alloc(4);
  decimals.writeUInt32BE(root.decimals);
  const count = Buffer.alloc(4);
  count.writeUInt32BE(root.leafCount);
  return sha256(
    'root',
    utf8(root.asset),
    decimals,
    utf8(root.checkpoint),
    Buffer.from(root.rootHash, 'hex'),
    utf8(root.totalLiabilities),
    count,
  ).toString('hex');
}

// ---------------------------------------------------------------------------------------------
// amounts
// ---------------------------------------------------------------------------------------------

function assertContext(ctx: TreeContext): void {
  if (
    typeof ctx.asset !== 'string' || ctx.asset.length === 0 || ctx.asset.length > 32 ||
    typeof ctx.checkpoint !== 'string' || ctx.checkpoint.length === 0 || ctx.checkpoint.length > 128 ||
    !Number.isInteger(ctx.decimals) || ctx.decimals < 0 || ctx.decimals > 24
  ) {
    throw new ProofOfReservesError('INVALID_INPUT', 'asset, decimals and checkpoint must be set');
  }
}

/** Exact conversion to atomic units. Never rounds: an amount finer than the asset allows is refused. */
export function toAtomic(amount: Decimal, decimals: number): bigint {
  if (amount.isNegative()) throw new ProofOfReservesError('NEGATIVE_BALANCE', 'negative amount');
  if (amount.scale > decimals) throw new ProofOfReservesError('NOT_REPRESENTABLE', 'finer than the asset precision');
  const atomic = amount.coef * 10n ** BigInt(decimals - amount.scale);
  if (atomic > MAX_SUM) throw new ProofOfReservesError('SUM_OVERFLOW', 'amount too large');
  return atomic;
}

export function fromAtomic(atomic: bigint, decimals: number): Decimal {
  return Decimal.parse(atomic.toString().padStart(decimals + 1, '0').replace(new RegExp(`(\\d{${decimals}})$`), decimals > 0 ? '.$1' : ''));
}

// ---------------------------------------------------------------------------------------------
// build
// ---------------------------------------------------------------------------------------------

/**
 * Build the sum tree. Throws {@link ProofOfReservesError} on duplicate accounts, negative or
 * non-representable balances, weak nonces, or a total that does not fit the sum width. Never returns a
 * partial tree: a snapshot is either completely valid or refused.
 */
export function buildLiabilityTree(ctx: TreeContext, entries: readonly LiabilityEntry[], options: BuildOptions = {}): LiabilityTree {
  assertContext(ctx);
  if (entries.length > MAX_LEAVES) throw new ProofOfReservesError('TOO_MANY_LEAVES', 'too many accounts for one tree');
  const ctxHash = contextHash(ctx);
  const nonceFor = options.nonceFor ?? (() => randomBytes(32));

  const seen = new Set<string>();
  interface Leaf { readonly accountId: string; readonly nonce: Buffer; readonly id: Buffer; readonly node: Hashed }
  const leaves: Leaf[] = [];
  let total = 0n;
  for (const entry of entries) {
    if (typeof entry.accountId !== 'string' || entry.accountId.length === 0) {
      throw new ProofOfReservesError('INVALID_INPUT', 'empty account id');
    }
    if (seen.has(entry.accountId)) throw new ProofOfReservesError('DUPLICATE_ACCOUNT', 'account listed twice');
    seen.add(entry.accountId);
    const sum = toAtomic(entry.balance, ctx.decimals);
    const nonce = Buffer.from(nonceFor(entry.accountId));
    if (nonce.length < MIN_NONCE_BYTES) throw new ProofOfReservesError('WEAK_NONCE', 'nonce shorter than 16 bytes');
    total += sum;
    if (total > MAX_SUM) throw new ProofOfReservesError('SUM_OVERFLOW', 'total liabilities too large');
    const id = leafId(entry.accountId, nonce, ctxHash);
    leaves.push({ accountId: entry.accountId, nonce, id, node: { hash: leafHash(id, sum, ctxHash), sum } });
  }
  // Order by the blinded id: deterministic for fixed nonces and independent of input order.
  leaves.sort((a, b) => Buffer.compare(a.id, b.id));

  const empty = emptyNode(ctxHash);
  const levels: Hashed[][] = [leaves.length === 0 ? [empty] : leaves.map((l) => l.node)];
  while ((levels[levels.length - 1] as Hashed[]).length > 1) {
    const below = levels[levels.length - 1] as Hashed[];
    const next: Hashed[] = [];
    for (let i = 0; i < below.length; i += 2) {
      const left = below[i] as Hashed;
      const right = below[i + 1] ?? empty;
      next.push({ hash: nodeHash(left, right, ctxHash), sum: left.sum + right.sum });
    }
    levels.push(next);
  }
  const top = (levels[levels.length - 1] as Hashed[])[0] as Hashed;
  if (top.sum !== total) throw new ProofOfReservesError('INVALID_INPUT', 'internal sum mismatch');

  const unsigned = {
    asset: ctx.asset,
    decimals: ctx.decimals,
    checkpoint: ctx.checkpoint,
    rootHash: top.hash.toString('hex'),
    totalLiabilities: fromAtomic(total, ctx.decimals).toString(),
    leafCount: leaves.length,
  };
  const root: PublishedRoot = { ...unsigned, digest: digestOf(unsigned) };

  const indexOf = new Map(leaves.map((l, i) => [l.accountId, i]));
  return {
    root,
    proofFor(accountId: string): InclusionProof | undefined {
      const start = indexOf.get(accountId);
      if (start === undefined) return undefined;
      const path: PathStep[] = [];
      let index = start;
      for (let depth = 0; depth < levels.length - 1; depth++) {
        const level = levels[depth] as Hashed[];
        const siblingIndex = index ^ 1;
        const sibling = level[siblingIndex] ?? empty;
        path.push({ hash: sibling.hash.toString('hex'), sum: sibling.sum.toString(), side: siblingIndex < index ? 'L' : 'R' });
        index >>= 1;
      }
      return { nonce: (leaves[start] as Leaf).nonce.toString('hex'), path };
    },
  };
}

// ---------------------------------------------------------------------------------------------
// verify (what a user runs; it needs nothing but the published root)
// ---------------------------------------------------------------------------------------------

function expectedDepth(leafCount: number): number {
  let depth = 0;
  for (let width = Math.max(leafCount, 1); width > 1; width = Math.ceil(width / 2)) depth++;
  return depth;
}

/**
 * Check that `balance` of `accountId` is counted in the tree committed to by `root`. The root is the
 * value the user obtained out of band (published page, signed statement); it is never trusted from
 * the proof itself.
 */
export function verifyInclusion(root: PublishedRoot, accountId: string, balance: Decimal, proof: InclusionProof): InclusionResult {
  const fail = (reason: Extract<InclusionResult, { ok: false }>['reason']): InclusionResult => ({ ok: false, reason });
  try {
    if (!root || !proof || !Array.isArray(proof.path)) return fail('MALFORMED');
    assertContext(root);
    if (typeof accountId !== 'string' || accountId.length === 0 || !HEX_64.test(root.rootHash) ||
        typeof proof.nonce !== 'string' || !/^(?:[0-9a-f]{2}){16,}$/.test(proof.nonce)) {
      return fail('MALFORMED');
    }
    if (!Number.isInteger(root.leafCount) || root.leafCount < 1 || root.leafCount > MAX_LEAVES) return fail('MALFORMED');
    if (digestOf({ asset: root.asset, decimals: root.decimals, checkpoint: root.checkpoint, rootHash: root.rootHash, totalLiabilities: root.totalLiabilities, leafCount: root.leafCount }) !== root.digest) {
      return fail('DIGEST_MISMATCH');
    }
    const total = toAtomic(Decimal.parse(root.totalLiabilities), root.decimals);
    if (proof.path.length !== expectedDepth(root.leafCount)) return fail('WRONG_PATH_LENGTH');

    const ctxHash = contextHash(root);
    const own = toAtomic(balance, root.decimals);
    let current: Hashed = { hash: leafHash(leafId(accountId, Buffer.from(proof.nonce, 'hex'), ctxHash), own, ctxHash), sum: own };
    for (const step of proof.path) {
      if (!step || !HEX_64.test(step.hash) || !/^\d{1,40}$/.test(step.sum) || (step.side !== 'L' && step.side !== 'R')) return fail('MALFORMED');
      const sum = BigInt(step.sum);
      // A negative sibling could cancel other customers' balances; the width bound stops wrap-around.
      if (sum < 0n || sum > MAX_SUM) return fail('INVALID_SUM');
      const sibling: Hashed = { hash: Buffer.from(step.hash, 'hex'), sum };
      const combined = current.sum + sibling.sum;
      if (combined > MAX_SUM) return fail('INVALID_SUM');
      current = {
        hash: step.side === 'L' ? nodeHash(sibling, current, ctxHash) : nodeHash(current, sibling, ctxHash),
        sum: combined,
      };
    }
    if (current.hash.toString('hex') !== root.rootHash || current.sum !== total) return fail('ROOT_MISMATCH');
    return { ok: true };
  } catch (error) {
    if (error instanceof ProofOfReservesError || error instanceof RangeError) return fail('MALFORMED');
    throw error;
  }
}

/** Verify that a user-held root belongs to the expected snapshot before trusting any proof against it. */
export function sameSnapshot(a: PublishedRoot, b: PublishedRoot): boolean {
  return a.digest === b.digest && a.asset === b.asset && a.checkpoint === b.checkpoint && a.rootHash === b.rootHash;
}

// ---------------------------------------------------------------------------------------------
// assessment against reserves
// ---------------------------------------------------------------------------------------------

/**
 * Stated with every assessment so that a result is never read as more than it is. Keep in sync with
 * docs/security/PROOF-OF-RESERVES.md.
 */
export const PROOF_LIMITATIONS: readonly string[] = Object.freeze([
  'The reserve total is supplied by the operator. This module does not prove that the wallets exist or are controlled by the operator (that needs signed ownership challenges and an independent chain observer).',
  'A customer can only confirm that THEIR balance was counted. Accounts omitted from the tree are detected only if the omitted customers check, so assurance is probabilistic and grows with the share of customers who verify.',
  'The proof is a snapshot at one checkpoint. It says nothing about the time before or after it (borrowed or temporary funds, window dressing).',
  'Only customer balances of one asset are covered. Other liabilities (loans, fees owed, derivative positions, off-ledger claims) and cross-asset netting are out of scope.',
  'The published total and leaf count reveal aggregate size; blinded identifiers do not protect a customer who shares their own proof.',
  'This is a software check, not an audit or legal assurance, and it runs on synthetic data until an independent reviewer approves a real deployment.',
]);

export interface ReserveEvidence {
  readonly asset: string;
  /** Checkpoint at which `reserves` was observed. Must equal the tree checkpoint. */
  readonly checkpoint: string;
  /** Finalised on-chain reserves in this asset (for example the inventory of a reconciliation). */
  readonly reserves: Decimal;
  /** Liability total of the ledger at the same checkpoint, to cross-check the tree against. */
  readonly ledgerLiability: Decimal;
}

export type ReserveAssessment =
  | {
      readonly state: 'UNVERIFIED';
      readonly reason: 'ASSET_MISMATCH' | 'CHECKPOINT_MISMATCH' | 'INVALID_ROOT' | 'INVALID_AMOUNT' | 'TREE_LEDGER_MISMATCH';
      readonly limitations: readonly string[];
    }
  | {
      readonly state: 'SOLVENT' | 'INSOLVENT';
      readonly reserves: Decimal;
      readonly liabilities: Decimal;
      /** reserves - liabilities; negative for INSOLVENT. */
      readonly margin: Decimal;
      readonly limitations: readonly string[];
    };

/**
 * Compare reserves with the liabilities proven by the tree. Fails closed: any mismatch between the
 * tree, the ledger and the reserve observation is UNVERIFIED, never SOLVENT.
 */
export function assessReserves(root: PublishedRoot, evidence: ReserveEvidence): ReserveAssessment {
  const unverified = (reason: Extract<ReserveAssessment, { state: 'UNVERIFIED' }>['reason']): ReserveAssessment => ({
    state: 'UNVERIFIED',
    reason,
    limitations: PROOF_LIMITATIONS,
  });
  let liabilities: Decimal;
  try {
    assertContext(root);
    if (!HEX_64.test(root.rootHash) || !Number.isInteger(root.leafCount) || root.leafCount < 0 ||
        root.leafCount > MAX_LEAVES || digestOf(root) !== root.digest) return unverified('INVALID_ROOT');
    liabilities = Decimal.parse(root.totalLiabilities);
    toAtomic(liabilities, root.decimals);
    if (root.leafCount === 0 && (!liabilities.isZero() || root.rootHash !== emptyNode(contextHash(root)).hash.toString('hex'))) {
      return unverified('INVALID_ROOT');
    }
  } catch {
    return unverified('INVALID_ROOT');
  }
  if (evidence.asset !== root.asset) return unverified('ASSET_MISMATCH');
  if (evidence.checkpoint !== root.checkpoint) return unverified('CHECKPOINT_MISMATCH');
  if (evidence.reserves.isNegative() || evidence.ledgerLiability.isNegative()) return unverified('INVALID_AMOUNT');
  if (!liabilities.eq(evidence.ledgerLiability)) return unverified('TREE_LEDGER_MISMATCH');
  const margin = evidence.reserves.sub(liabilities);
  return {
    state: margin.isNegative() ? 'INSOLVENT' : 'SOLVENT',
    reserves: evidence.reserves,
    liabilities,
    margin,
    limitations: PROOF_LIMITATIONS,
  };
}
