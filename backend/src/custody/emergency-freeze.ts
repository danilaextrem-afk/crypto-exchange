/**
 * Emergency freeze of financial operations.
 *
 * Design rule: FREEZING IS EASY, UNFREEZING IS HARD.
 *  - Anyone the caller authenticated (a quorum member or an automated monitor) can freeze at once.
 *    Freezing only removes privileges, so it needs no second person.
 *  - Lifting a freeze needs a quorum: at least `threshold` DISTINCT members, covering at least `minRoles`
 *    DISTINCT roles, each signing the exact release request with their own Ed25519 key, after a cooling-off
 *    period. One administrator, however privileged on the server, holds one key and can not do it alone.
 *
 * The state is never a mutable flag. It is derived by replaying an append-only, hash-chained event log and
 * RE-VERIFYING every signature during replay. A row written straight into the database (forged release,
 * under-quorum release, release bound to another freeze, approval from a removed member) is recorded as
 * ignored and the freeze stays. A broken chain blocks everything (fail closed).
 *
 * Residual risks (see docs/security/CUSTODY-CONTROLS.md): removing the newest rows or restoring an older copy
 * of the whole database can not be seen from inside the log; the state anchor (state-anchor.ts) covers that.
 * Event times come from the service clock; the log only enforces that they never go backwards.
 */
import type { Database } from '../db/database.ts';
import { canonicalJson, isEd25519PublicKey, sha256Hex, verifyEd25519, ZERO_HASH } from './canonical.ts';
import { ALL_GUARDED_OPERATIONS, CustodyFrozenError } from './operation-gate.ts';
import type { GuardedOperation, OperationContext, OperationGate } from './operation-gate.ts';
import { ensureCustodySchema } from './schema.ts';

export interface QuorumMember {
  readonly id: string;
  readonly role: string;
  /** Base64 SPKI DER Ed25519 public key. The private key never reaches the server. */
  readonly publicKey: string;
}

export interface QuorumConfig {
  readonly members: readonly QuorumMember[];
  readonly threshold: number;
  readonly minRoles: number;
  /** A freeze can not be released earlier than this after it was raised. */
  readonly minFreezeMs: number;
  /** Longest validity of one release request. */
  readonly requestTtlMs: number;
}

export type FreezeScope =
  | { readonly kind: 'ALL' }
  | { readonly kind: 'ASSET'; readonly asset: string }
  | { readonly kind: 'NETWORK'; readonly network: string }
  | { readonly kind: 'WALLET'; readonly walletId: string };

export interface FreezeTrigger {
  readonly kind: 'MEMBER' | 'SYSTEM';
  readonly id: string;
}

export interface ActiveFreeze {
  readonly id: string;
  readonly seq: number;
  readonly at: number;
  readonly scope: FreezeScope;
  readonly operations: readonly GuardedOperation[];
  readonly reason: string;
  readonly trigger: FreezeTrigger;
}

export interface FreezeEvent {
  readonly seq: number;
  readonly kind: string;
  readonly at: number;
  readonly payload: Record<string, unknown>;
  readonly prevHash: string;
  readonly hash: string;
}

export interface IgnoredEvent {
  readonly seq: number;
  readonly kind: string;
  readonly reason: string;
}

export interface ReleaseRequestView {
  readonly id: string;
  readonly freezeId: string;
  readonly expiresAtMs: number;
  readonly approvals: readonly string[];
}

export interface FreezeState {
  readonly chainOk: boolean;
  readonly chainError: string | null;
  readonly headSeq: number;
  readonly headHash: string;
  readonly initialized: boolean;
  readonly quorum: QuorumConfig | null;
  readonly quorumDigest: string | null;
  readonly freezes: readonly ActiveFreeze[];
  readonly requests: readonly ReleaseRequestView[];
  readonly ignored: readonly IgnoredEvent[];
}

const ID = /^[a-z0-9][a-z0-9_-]{2,63}$/;
const ROLE = /^[A-Z][A-Z_]{1,23}$/;
const SYSTEM_ID = /^[a-z][a-z0-9_.:-]{2,63}$/;
const ASSET = /^[A-Z0-9]{1,16}$/;
const NAME = /^[a-z0-9][a-z0-9_.:-]{0,63}$/;
const REASON = /^[A-Za-z0-9 _.:/,()-]{3,120}$/;
const MAX_ACTIVE_FREEZES = 64;
const MAX_MEMBERS = 32;
const WEEK_MS = 7 * 86_400_000;

export function validateQuorumConfig(config: unknown): config is QuorumConfig {
  if (typeof config !== 'object' || config === null) return false;
  const c = config as Record<string, unknown>;
  const members = c.members;
  if (!Array.isArray(members) || members.length < 3 || members.length > MAX_MEMBERS) return false;
  const ids = new Set<string>();
  const keys = new Set<string>();
  const roles = new Set<string>();
  for (const member of members as unknown[]) {
    if (typeof member !== 'object' || member === null) return false;
    const m = member as Record<string, unknown>;
    if (typeof m.id !== 'string' || !ID.test(m.id) || typeof m.role !== 'string' || !ROLE.test(m.role) || !isEd25519PublicKey(m.publicKey)) return false;
    // The same key under two names would let one person count as two approvers.
    if (ids.has(m.id) || keys.has(m.publicKey)) return false;
    ids.add(m.id);
    keys.add(m.publicKey);
    roles.add(m.role);
  }
  const { threshold, minRoles, minFreezeMs, requestTtlMs } = c;
  if (!Number.isSafeInteger(threshold) || !Number.isSafeInteger(minRoles) || !Number.isSafeInteger(minFreezeMs) || !Number.isSafeInteger(requestTtlMs)) return false;
  const t = threshold as number, r = minRoles as number, f = minFreezeMs as number, ttl = requestTtlMs as number;
  return t >= 2 && t <= members.length && r >= 2 && r <= t && r <= roles.size && f >= 0 && f <= WEEK_MS && ttl >= 1000 && ttl <= WEEK_MS;
}

function normalizeQuorum(config: QuorumConfig): QuorumConfig {
  return {
    members: [...config.members].map((m) => ({ id: m.id, role: m.role, publicKey: m.publicKey })).sort((a, b) => (a.id < b.id ? -1 : 1)),
    threshold: config.threshold, minRoles: config.minRoles, minFreezeMs: config.minFreezeMs, requestTtlMs: config.requestTtlMs,
  };
}

export function quorumDigest(config: QuorumConfig): string {
  return sha256Hex('veltrix-custody/quorum/v1', canonicalJson(normalizeQuorum(config)));
}

export function releaseMessage(freezeId: string, requestId: string, expiresAtMs: number, digest: string): string {
  return ['veltrix-custody/release/v1', freezeId, requestId, String(expiresAtMs), digest].join('|');
}

export function rotateMessage(previousDigest: string, nextDigest: string): string {
  return ['veltrix-custody/rotate/v1', previousDigest, nextDigest].join('|');
}

export function eventHash(prevHash: string, kind: string, at: number, payload: Record<string, unknown>): string {
  return sha256Hex('veltrix-custody/freeze-event/v1', prevHash, kind, String(at), canonicalJson(payload));
}

function validScope(value: unknown): value is FreezeScope {
  if (typeof value !== 'object' || value === null) return false;
  const s = value as Record<string, unknown>;
  switch (s.kind) {
    case 'ALL': return Object.keys(s).length === 1;
    case 'ASSET': return typeof s.asset === 'string' && ASSET.test(s.asset) && Object.keys(s).length === 2;
    case 'NETWORK': return typeof s.network === 'string' && NAME.test(s.network) && Object.keys(s).length === 2;
    case 'WALLET': return typeof s.walletId === 'string' && NAME.test(s.walletId) && Object.keys(s).length === 2;
    default: return false;
  }
}

/** A scoped freeze whose context value is missing blocks: when in doubt, stop. */
export function scopeCovers(scope: FreezeScope, context: OperationContext): boolean {
  switch (scope.kind) {
    case 'ALL': return true;
    case 'ASSET': return context.asset === undefined || context.asset === scope.asset;
    case 'NETWORK': return context.network === undefined || context.network === scope.network;
    case 'WALLET': return context.walletId === undefined || context.walletId === scope.walletId;
  }
}

interface Request {
  readonly id: string;
  readonly freezeId: string;
  readonly expiresAtMs: number;
  readonly quorumDigest: string;
  readonly approvals: Map<string, string>;
}

/** Pure replay. Also used by independent verifiers; it never touches a database. */
export function replayFreezeEvents(events: readonly FreezeEvent[]): FreezeState {
  let quorum: QuorumConfig | null = null;
  let digest: string | null = null;
  const freezes = new Map<string, ActiveFreeze>();
  const requests = new Map<string, Request>();
  const ignored: IgnoredEvent[] = [];
  let prevHash = ZERO_HASH;
  let prevAt = 0;
  let prevSeq = 0;
  let chainOk = true;
  let chainError: string | null = null;

  const members = (): ReadonlyMap<string, QuorumMember> => new Map((quorum?.members ?? []).map((m) => [m.id, m]));
  const finish = (): FreezeState => ({
    chainOk, chainError, headSeq: prevSeq, headHash: prevHash, initialized: quorum !== null, quorum, quorumDigest: digest,
    freezes: [...freezes.values()],
    requests: [...requests.values()].map((r) => ({ id: r.id, freezeId: r.freezeId, expiresAtMs: r.expiresAtMs, approvals: [...r.approvals.keys()].sort() })),
    ignored,
  });

  for (const event of events) {
    const fail = (why: string): FreezeState => {
      chainOk = false;
      chainError = `event ${event.seq}: ${why}`;
      return finish();
    };
    if (!Number.isSafeInteger(event.seq) || event.seq <= prevSeq) return fail('sequence does not increase');
    if (event.prevHash !== prevHash) return fail('previous hash does not match');
    if (!Number.isSafeInteger(event.at) || event.at < prevAt) return fail('time goes backwards');
    let expected: string;
    try { expected = eventHash(event.prevHash, event.kind, event.at, event.payload); } catch { return fail('payload is not canonical'); }
    if (expected !== event.hash) return fail('hash does not match content');
    prevHash = event.hash;
    prevAt = event.at;
    prevSeq = event.seq;

    const skip = (reason: string): void => { ignored.push({ seq: event.seq, kind: event.kind, reason }); };
    const p = event.payload;
    switch (event.kind) {
      case 'QUORUM_INIT': {
        if (quorum !== null) { skip('quorum already initialized'); break; }
        if (!validateQuorumConfig(p.config)) { skip('invalid quorum configuration'); break; }
        quorum = normalizeQuorum(p.config);
        digest = quorumDigest(quorum);
        break;
      }
      case 'QUORUM_ROTATE': {
        if (quorum === null || digest === null) { skip('no quorum to rotate'); break; }
        if (!validateQuorumConfig(p.config)) { skip('invalid quorum configuration'); break; }
        const next = normalizeQuorum(p.config);
        const message = rotateMessage(digest, quorumDigest(next));
        const reason = checkApprovals(quorum, message, p.approvals);
        if (reason !== null) { skip(`rotation: ${reason}`); break; }
        quorum = next;
        digest = quorumDigest(next);
        break;
      }
      case 'FREEZE': {
        const trigger = p.trigger as Record<string, unknown> | undefined;
        if (!validScope(p.scope) || typeof p.reason !== 'string' || !REASON.test(p.reason) || typeof trigger !== 'object' || trigger === null ||
            (trigger.kind !== 'MEMBER' && trigger.kind !== 'SYSTEM') || typeof trigger.id !== 'string' ||
            !(trigger.kind === 'MEMBER' ? ID : SYSTEM_ID).test(trigger.id)) { skip('invalid freeze'); break; }
        const operations = parseOperations(p.operations);
        if (operations === null) { skip('invalid operations'); break; }
        if (trigger.kind === 'MEMBER' && quorum !== null && !members().has(trigger.id)) { skip('trigger is not a quorum member'); break; }
        if (freezes.size >= MAX_ACTIVE_FREEZES) { skip('too many active freezes'); break; }
        freezes.set(event.hash, { id: event.hash, seq: event.seq, at: event.at, scope: p.scope, operations, reason: p.reason, trigger: { kind: trigger.kind, id: trigger.id } });
        break;
      }
      case 'RELEASE_REQUEST': {
        const freeze = typeof p.freezeId === 'string' ? freezes.get(p.freezeId) : undefined;
        if (quorum === null || digest === null) { skip('no quorum'); break; }
        if (freeze === undefined) { skip('freeze is not active'); break; }
        if (typeof p.requestedBy !== 'string' || !members().has(p.requestedBy)) { skip('requester is not a quorum member'); break; }
        const expiresAtMs = p.expiresAtMs;
        if (typeof expiresAtMs !== 'number' || !Number.isSafeInteger(expiresAtMs) || expiresAtMs <= event.at || expiresAtMs > event.at + quorum.requestTtlMs) { skip('request validity is out of range'); break; }
        requests.set(event.hash, { id: event.hash, freezeId: freeze.id, expiresAtMs, quorumDigest: digest, approvals: new Map() });
        break;
      }
      case 'RELEASE_APPROVAL': {
        const request = typeof p.requestId === 'string' ? requests.get(p.requestId) : undefined;
        if (request === undefined || quorum === null) { skip('unknown request'); break; }
        if (request.quorumDigest !== digest) { skip('request belongs to an earlier quorum'); break; }
        if (event.at >= request.expiresAtMs) { skip('request expired'); break; }
        const member = typeof p.memberId === 'string' ? members().get(p.memberId) : undefined;
        if (member === undefined || typeof p.signature !== 'string') { skip('approver is not a quorum member'); break; }
        if (!verifyEd25519(member.publicKey, releaseMessage(request.freezeId, request.id, request.expiresAtMs, request.quorumDigest), p.signature)) { skip('signature does not verify'); break; }
        if (!request.approvals.has(member.id)) request.approvals.set(member.id, p.signature);
        break;
      }
      case 'RELEASE': {
        const request = typeof p.requestId === 'string' ? requests.get(p.requestId) : undefined;
        if (request === undefined || quorum === null) { skip('unknown request'); break; }
        const freeze = freezes.get(request.freezeId);
        if (freeze === undefined) { skip('freeze is not active'); break; }
        if (request.quorumDigest !== digest) { skip('request belongs to an earlier quorum'); break; }
        if (event.at >= request.expiresAtMs) { skip('request expired'); break; }
        if (event.at - freeze.at < quorum.minFreezeMs) { skip('cooling-off period has not passed'); break; }
        const roster = members();
        const roles = new Set<string>();
        let count = 0;
        for (const memberId of request.approvals.keys()) {
          const member = roster.get(memberId);
          if (member === undefined) continue;
          count += 1;
          roles.add(member.role);
        }
        if (count < quorum.threshold) { skip(`needs ${quorum.threshold} approvals, has ${count}`); break; }
        if (roles.size < quorum.minRoles) { skip(`needs ${quorum.minRoles} distinct roles, has ${roles.size}`); break; }
        freezes.delete(freeze.id);
        break;
      }
      default:
        skip('unknown event kind');
    }
  }
  return finish();
}

function parseOperations(value: unknown): GuardedOperation[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > ALL_GUARDED_OPERATIONS.length) return null;
  const out: GuardedOperation[] = [];
  for (const item of value as unknown[]) {
    if (typeof item !== 'string' || !(ALL_GUARDED_OPERATIONS as readonly string[]).includes(item) || out.includes(item as GuardedOperation)) return null;
    out.push(item as GuardedOperation);
  }
  return out;
}

/** Counts valid, distinct approvals over `message` from the given quorum. Returns a reason on failure, `null` on success. */
function checkApprovals(quorum: QuorumConfig, message: string, approvals: unknown): string | null {
  if (!Array.isArray(approvals)) return 'approvals are missing';
  const roster = new Map(quorum.members.map((m) => [m.id, m]));
  const seen = new Set<string>();
  const roles = new Set<string>();
  for (const approval of approvals as unknown[]) {
    if (typeof approval !== 'object' || approval === null) continue;
    const a = approval as Record<string, unknown>;
    const member = typeof a.memberId === 'string' ? roster.get(a.memberId) : undefined;
    if (member === undefined || seen.has(member.id) || typeof a.signature !== 'string') continue;
    if (!verifyEd25519(member.publicKey, message, a.signature)) continue;
    seen.add(member.id);
    roles.add(member.role);
  }
  if (seen.size < quorum.threshold) return `needs ${quorum.threshold} approvals, has ${seen.size}`;
  if (roles.size < quorum.minRoles) return `needs ${quorum.minRoles} distinct roles, has ${roles.size}`;
  return null;
}

export interface FreezeStatus {
  readonly frozen: boolean;
  readonly reason: string | null;
}

/** The service around the pure replay. Keep its database separate from the trading ledger. */
export class EmergencyFreeze implements OperationGate {
  private readonly db: Database;
  private readonly now: () => number;
  private readonly requireInitialized: boolean;

  constructor(db: Database, now: () => number = Date.now, options: { requireInitialized?: boolean } = {}) {
    this.db = db;
    this.now = now;
    // Default: a custody system without a release quorum is unusable on purpose, not open.
    this.requireInitialized = options.requireInitialized ?? true;
    ensureCustodySchema(db);
  }

  events(): FreezeEvent[] {
    return this.db.all<{ seq: number; kind: string; at: number; payload: string; prev_hash: string; hash: string }>(
      'SELECT seq, kind, at, payload, prev_hash, hash FROM custody_freeze_events ORDER BY seq',
    ).map((row) => ({ seq: Number(row.seq), kind: row.kind, at: Number(row.at), payload: parsePayload(row.payload), prevHash: row.prev_hash, hash: row.hash }));
  }

  state(): FreezeState {
    return replayFreezeEvents(this.events());
  }

  status(): FreezeStatus {
    const state = this.state();
    if (!state.chainOk) return { frozen: true, reason: `event chain is broken (${state.chainError ?? 'unknown'})` };
    if (!state.initialized && this.requireInitialized) return { frozen: true, reason: 'release quorum is not initialized' };
    const first = state.freezes[0];
    return first === undefined ? { frozen: false, reason: null } : { frozen: true, reason: first.reason };
  }

  /** Fails closed: an unreadable log blocks. */
  blocks(operation: GuardedOperation, context: OperationContext): boolean {
    try {
      const state = this.state();
      if (!state.chainOk) return true;
      if (!state.initialized && this.requireInitialized) return true;
      return state.freezes.some((f) => f.operations.includes(operation) && scopeCovers(f.scope, context));
    } catch {
      return true;
    }
  }

  assertOpen(operation: GuardedOperation, context: OperationContext): void {
    if (this.blocks(operation, context)) throw new CustodyFrozenError(`${operation} is frozen`);
  }

  initializeQuorum(config: QuorumConfig): void {
    if (!validateQuorumConfig(config)) throw new RangeError('invalid quorum configuration');
    this.append('QUORUM_INIT', { config: normalizeQuorum(config) });
  }

  /** Immediate. Idempotent for an identical active freeze. Returns the freeze id. */
  trigger(args: { scope: FreezeScope; reason: string; by: FreezeTrigger; operations?: readonly GuardedOperation[] }): string {
    const operations = [...(args.operations ?? ['WITHDRAWAL', 'SIGNING', 'INTERNAL_TRANSFER'])] as GuardedOperation[];
    return this.db.transaction(() => {
      const state = this.state();
      const same = state.freezes.find((f) => canonicalJson(f.scope) === canonicalJson(args.scope) && canonicalJson([...f.operations].sort()) === canonicalJson([...operations].sort()));
      if (same !== undefined) return same.id;
      return this.append('FREEZE', { scope: args.scope, operations, reason: args.reason, trigger: { kind: args.by.kind, id: args.by.id } }).hash;
    });
  }

  /** Returns what each approver must sign. */
  requestRelease(freezeId: string, requestedBy: string, ttlMs: number): { requestId: string; expiresAtMs: number; message: string } {
    return this.db.transaction(() => {
      const state = this.state();
      if (state.quorumDigest === null) throw new RangeError('release quorum is not initialized');
      const expiresAtMs = Math.max(this.now(), state.headSeq === 0 ? 0 : this.lastAt()) + ttlMs;
      const { hash } = this.append('RELEASE_REQUEST', { freezeId, requestedBy, expiresAtMs });
      return { requestId: hash, expiresAtMs, message: releaseMessage(freezeId, hash, expiresAtMs, state.quorumDigest) };
    });
  }

  submitApproval(requestId: string, memberId: string, signature: string): void {
    this.append('RELEASE_APPROVAL', { requestId, memberId, signature });
  }

  /** Throws unless the quorum rules hold at this moment. */
  release(requestId: string): void {
    this.append('RELEASE', { requestId });
  }

  rotateQuorum(config: QuorumConfig, approvals: ReadonlyArray<{ memberId: string; signature: string }>): void {
    if (!validateQuorumConfig(config)) throw new RangeError('invalid quorum configuration');
    this.append('QUORUM_ROTATE', { config: normalizeQuorum(config), approvals: approvals.map((a) => ({ memberId: a.memberId, signature: a.signature })) });
  }

  /** What the current quorum must sign to rotate to `next`. */
  rotationMessage(next: QuorumConfig): string {
    const state = this.state();
    if (state.quorumDigest === null) throw new RangeError('release quorum is not initialized');
    return rotateMessage(state.quorumDigest, quorumDigest(next));
  }

  private lastAt(): number {
    return Number(this.db.get<{ at: number }>('SELECT at FROM custody_freeze_events ORDER BY seq DESC LIMIT 1')?.at ?? 0);
  }

  /** Appends only events the replay ACCEPTS, so the service never writes something it would later ignore. */
  private append(kind: string, payload: Record<string, unknown>): FreezeEvent {
    return this.db.transaction(() => {
      const existing = this.events();
      const last = existing[existing.length - 1];
      const at = Math.max(this.now(), last?.at ?? 0);
      const prevHash = last?.hash ?? ZERO_HASH;
      const candidate: FreezeEvent = { seq: (last?.seq ?? 0) + 1, kind, at, payload, prevHash, hash: eventHash(prevHash, kind, at, payload) };
      const before = replayFreezeEvents(existing);
      if (!before.chainOk) throw new Error(`freeze log is broken: ${before.chainError ?? 'unknown'}`);
      const after = replayFreezeEvents([...existing, candidate]);
      const rejected = after.ignored.find((i) => i.seq === candidate.seq);
      if (rejected !== undefined) throw new RangeError(`${kind} rejected: ${rejected.reason}`);
      this.db.run('INSERT INTO custody_freeze_events (seq, kind, at, payload, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?)',
        candidate.seq, kind, at, canonicalJson(payload), prevHash, candidate.hash);
      return candidate;
    });
  }
}

function parsePayload(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : { __invalid: true };
  } catch {
    return { __invalid: true };
  }
}
