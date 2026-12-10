/**
 * Emergency halt for deposits, payouts and trading: easy to stop, hard to restart.
 *
 * SANDBOX / OFFLINE ONLY. A pure state machine: no database, no network, no authentication of its own
 * and not wired into the app. The caller passes an actor that its own session layer already
 * authenticated; persisting the snapshot and calling {@link EmergencyHalt.assertOpen} from the real
 * code paths are separate steps that must be agreed on GitHub, because they touch the funding
 * and LIVE code in other open pull requests.
 *
 * Design:
 * - Stopping is a single action by any authorised actor (the safe direction needs no quorum).
 * - Restarting needs a quorum of distinct actors with at least two distinct roles, none of whom
 *   engaged the halt, after a minimum waiting time. One administrator, or one person holding two
 *   administrator accounts, can never lift a halt alone.
 * - Approvals are bound to one halt episode (`episode`): approvals gathered for an earlier halt cannot
 *   release a later one, and a new halt cancels any pending release.
 * - Fail closed: an unknown scope, an unreadable or regressed snapshot, or a thrown error while
 *   checking all count as halted.
 */

export type Scope = 'DEPOSITS' | 'PAYOUTS' | 'TRADING';
export const SCOPES: readonly Scope[] = Object.freeze(['DEPOSITS', 'PAYOUTS', 'TRADING']);

export type Role = 'OPERATOR' | 'RISK' | 'SECURITY' | 'ADMIN' | 'SYSTEM';

export interface Actor {
  readonly id: string;
  readonly role: Role;
}

export type HaltErrorCode =
  | 'NOT_AUTHORISED'
  | 'INVALID_INPUT'
  | 'NOT_HALTED'
  | 'TOO_EARLY'
  | 'SELF_RELEASE'
  | 'NO_RELEASE_REQUEST'
  | 'RELEASE_EXPIRED'
  | 'RELEASE_ALREADY_REQUESTED'
  | 'BAD_SNAPSHOT'
  | 'SNAPSHOT_REGRESSION'
  | 'HALTED';

export class EmergencyHaltError extends Error {
  readonly code: HaltErrorCode;
  readonly scope?: Scope;
  constructor(code: HaltErrorCode, message: string, scope?: Scope) {
    super(message);
    this.name = 'EmergencyHaltError';
    this.code = code;
    if (scope !== undefined) this.scope = scope;
  }
}

export interface ReleaseRequest {
  readonly requestedBy: string;
  readonly openedAt: number;
  readonly approvals: readonly { readonly actorId: string; readonly role: Role; readonly at: number }[];
}

export interface ScopeState {
  readonly halted: boolean;
  /** Increments on every halt. Binds a release request to the halt it was made for. */
  readonly episode: number;
  readonly haltedAt: number | null;
  readonly engagedBy: string | null;
  readonly reason: string | null;
  readonly release: ReleaseRequest | null;
}

export interface HaltSnapshot {
  readonly version: 1;
  /** Increments on every change; a restore refuses to go back to a lower value. */
  readonly seq: number;
  readonly scopes: Readonly<Record<Scope, ScopeState>>;
}

export type HaltEvent =
  | { readonly type: 'HALTED'; readonly scope: Scope; readonly by: string; readonly role: Role; readonly reason: string; readonly episode: number; readonly at: number }
  | { readonly type: 'RELEASE_REQUESTED'; readonly scope: Scope; readonly by: string; readonly episode: number; readonly at: number }
  | { readonly type: 'RELEASE_APPROVED'; readonly scope: Scope; readonly by: string; readonly episode: number; readonly at: number }
  | { readonly type: 'RELEASE_CANCELLED'; readonly scope: Scope; readonly by: string; readonly episode: number; readonly at: number }
  | { readonly type: 'RELEASED'; readonly scope: Scope; readonly episode: number; readonly approvedBy: readonly string[]; readonly at: number };

export interface HaltConfig {
  /** Distinct approvers needed to lift a halt, requester included. At least 2. */
  readonly releaseQuorum: number;
  /** Distinct roles needed among those approvers. At least 2. */
  readonly releaseRoles: number;
  /** A halt cannot be lifted sooner than this after it was engaged. */
  readonly minHaltMs: number;
  /** A release request that is not completed within this time lapses. */
  readonly releaseTtlMs: number;
  readonly clock: () => number;
  /** Receives every change, in order. Intended for the financial event chain and alerting. */
  readonly onEvent?: (event: HaltEvent) => void;
}

const SAFE_REASON = /^[A-Za-z0-9 _.:/,()-]{3,200}$/;
const SAFE_ID = /^[A-Za-z0-9_.:@-]{1,128}$/;
const ROLES: readonly Role[] = ['OPERATOR', 'RISK', 'SECURITY', 'ADMIN', 'SYSTEM'];
/** Who may stop. SYSTEM is the automatic trigger (for example a failed reconciliation). */
const MAY_HALT: readonly Role[] = ROLES;
/** Who may take part in a release. SYSTEM never releases anything. */
const MAY_RELEASE: readonly Role[] = ['OPERATOR', 'RISK', 'SECURITY', 'ADMIN'];

const open = (): ScopeState => ({ halted: false, episode: 0, haltedAt: null, engagedBy: null, reason: null, release: null });
const halted = (episode: number, at: number, by: string, reason: string): ScopeState => ({ halted: true, episode, haltedAt: at, engagedBy: by, reason, release: null });
const validTime = (time: unknown): time is number => typeof time === 'number' && Number.isSafeInteger(time) && time >= 0;

export class EmergencyHalt {
  private readonly cfg: HaltConfig;
  private scopes: Record<Scope, ScopeState>;
  private seq: number;

  constructor(config: HaltConfig, restoreFrom?: HaltSnapshot, options: { minSeq?: number } = {}) {
    if (!Number.isInteger(config.releaseQuorum) || config.releaseQuorum < 2 || !Number.isInteger(config.releaseRoles) || config.releaseRoles < 2 ||
        config.releaseRoles > config.releaseQuorum || !validTime(config.minHaltMs) ||
        !validTime(config.releaseTtlMs) || config.releaseTtlMs === 0 || !validTime(options.minSeq ?? 0)) {
      throw new EmergencyHaltError('INVALID_INPUT', 'quorum and distinct roles must be at least 2, roles must not exceed the quorum');
    }
    this.cfg = config;
    this.scopes = { DEPOSITS: open(), PAYOUTS: open(), TRADING: open() };
    this.seq = 0;
    if (restoreFrom !== undefined || (options.minSeq ?? 0) > 0) {
      try {
        this.restore(restoreFrom, options.minSeq ?? 0);
      } catch (error) {
        // An unreadable snapshot must never reopen the exchange: start fully halted and say so.
        const observed = this.cfg.clock();
        const at = validTime(observed) ? observed : 0;
        this.scopes = { DEPOSITS: halted(1, at, 'system', 'snapshot unreadable'), PAYOUTS: halted(1, at, 'system', 'snapshot unreadable'), TRADING: halted(1, at, 'system', 'snapshot unreadable') };
        this.seq = Math.max(options.minSeq ?? 0, 0) + 1;
        if (!(error instanceof EmergencyHaltError)) throw error;
      }
    }
  }

  // ----- reads --------------------------------------------------------------------------------

  /** True only if the scope is known and not halted. Anything else is closed. */
  isOpen(scope: Scope): boolean {
    return SCOPES.includes(scope) && this.scopes[scope].halted === false;
  }

  /** Call at the top of every code path that moves value in this scope. */
  assertOpen(scope: Scope): void {
    if (!this.isOpen(scope)) throw new EmergencyHaltError('HALTED', `${String(scope)} is halted`, scope);
  }

  state(scope: Scope): ScopeState {
    return structuredClone(this.require(scope));
  }

  snapshot(): HaltSnapshot {
    return { version: 1, seq: this.seq, scopes: structuredClone(this.scopes) };
  }

  // ----- stopping: one authorised actor is enough ----------------------------------------------

  /** Halt one or more scopes. Idempotent: an already halted scope keeps its original episode and engager. */
  halt(actor: Actor, scopes: readonly Scope[], reason: string): void {
    this.authorise(actor, MAY_HALT);
    if (!Array.isArray(scopes) || scopes.length === 0 || scopes.some((s) => !SCOPES.includes(s))) throw new EmergencyHaltError('INVALID_INPUT', 'unknown scope');
    if (typeof reason !== 'string' || !SAFE_REASON.test(reason)) throw new EmergencyHaltError('INVALID_INPUT', 'reason must be 3-200 plain characters');
    const observed = this.cfg.clock();
    const at = validTime(observed) ? observed : 0;
    for (const scope of new Set<Scope>(scopes)) {
      const current = this.scopes[scope];
      if (current.halted) continue;
      const episode = current.episode + 1;
      this.scopes[scope] = halted(episode, at, actor.id, reason);
      this.bump();
      this.emit({ type: 'HALTED', scope, by: actor.id, role: actor.role, reason, episode, at });
    }
  }

  /** Cancel a pending release. Stopping a restart is the safe direction, so any authorised actor may. */
  cancelRelease(actor: Actor, scope: Scope): void {
    this.authorise(actor, MAY_HALT);
    const current = this.require(scope);
    if (!current.halted || current.release === null) throw new EmergencyHaltError('NO_RELEASE_REQUEST', 'no release pending', scope);
    this.scopes[scope] = { ...current, release: null };
    this.bump();
    this.emit({ type: 'RELEASE_CANCELLED', scope, by: actor.id, episode: current.episode, at: this.cfg.clock() });
  }

  // ----- restarting: quorum, independence, delay -----------------------------------------------

  requestRelease(actor: Actor, scope: Scope): void {
    this.authorise(actor, MAY_RELEASE);
    const current = this.require(scope);
    if (!current.halted) throw new EmergencyHaltError('NOT_HALTED', 'scope is not halted', scope);
    if (actor.id === current.engagedBy) throw new EmergencyHaltError('SELF_RELEASE', 'the actor who halted cannot release', scope);
    const now = this.releaseTime(scope);
    if (now - (current.haltedAt as number) < this.cfg.minHaltMs) throw new EmergencyHaltError('TOO_EARLY', 'minimum halt time has not passed', scope);
    if (current.release !== null && now - current.release.openedAt <= this.cfg.releaseTtlMs) {
      throw new EmergencyHaltError('RELEASE_ALREADY_REQUESTED', 'a release is already pending', scope);
    }
    this.scopes[scope] = { ...current, release: { requestedBy: actor.id, openedAt: now, approvals: [{ actorId: actor.id, role: actor.role, at: now }] } };
    this.bump();
    this.emit({ type: 'RELEASE_REQUESTED', scope, by: actor.id, episode: current.episode, at: now });
  }

  /** Add an approval. Returns true when this approval completed the quorum and the scope reopened. */
  approveRelease(actor: Actor, scope: Scope): boolean {
    this.authorise(actor, MAY_RELEASE);
    const current = this.require(scope);
    if (!current.halted) throw new EmergencyHaltError('NOT_HALTED', 'scope is not halted', scope);
    const request = current.release;
    if (request === null) throw new EmergencyHaltError('NO_RELEASE_REQUEST', 'no release pending', scope);
    const now = this.releaseTime(scope);
    if (now < request.approvals.at(-1)!.at) throw new EmergencyHaltError('TOO_EARLY', 'release clock regressed', scope);
    if (now - request.openedAt > this.cfg.releaseTtlMs) {
      this.scopes[scope] = { ...current, release: null };
      this.bump();
      throw new EmergencyHaltError('RELEASE_EXPIRED', 'the release request lapsed; start again', scope);
    }
    if (actor.id === current.engagedBy) throw new EmergencyHaltError('SELF_RELEASE', 'the actor who halted cannot release', scope);
    if (request.approvals.some((a) => a.actorId === actor.id)) return false; // idempotent
    const approvals = [...request.approvals, { actorId: actor.id, role: actor.role, at: now }];
    this.emit({ type: 'RELEASE_APPROVED', scope, by: actor.id, episode: current.episode, at: now });
    const roles = new Set(approvals.map((a) => a.role));
    if (approvals.length >= this.cfg.releaseQuorum && roles.size >= this.cfg.releaseRoles) {
      this.scopes[scope] = { ...open(), episode: current.episode };
      this.bump();
      this.emit({ type: 'RELEASED', scope, episode: current.episode, approvedBy: approvals.map((a) => a.actorId), at: now });
      return true;
    }
    this.scopes[scope] = { ...current, release: { ...request, approvals } };
    this.bump();
    return false;
  }

  // ----- internals -----------------------------------------------------------------------------

  private authorise(actor: Actor, allowed: readonly Role[]): void {
    if (typeof actor !== 'object' || actor === null || typeof actor.id !== 'string' || !SAFE_ID.test(actor.id) || !allowed.includes(actor.role)) {
      throw new EmergencyHaltError('NOT_AUTHORISED', 'actor may not perform this action');
    }
  }

  private require(scope: Scope): ScopeState {
    if (!SCOPES.includes(scope)) throw new EmergencyHaltError('INVALID_INPUT', 'unknown scope');
    return this.scopes[scope];
  }

  private bump(): void {
    this.seq += 1;
  }

  private emit(event: HaltEvent): void {
    this.cfg.onEvent?.(event);
  }

  private releaseTime(scope: Scope): number {
    const now = this.cfg.clock();
    if (!validTime(now)) throw new EmergencyHaltError('INVALID_INPUT', 'invalid release clock', scope);
    return now;
  }

  private restore(snapshot: HaltSnapshot | undefined, minSeq: number): void {
    if (typeof snapshot !== 'object' || snapshot === null || snapshot.version !== 1 || !Number.isSafeInteger(snapshot.seq) || snapshot.seq < 0) {
      throw new EmergencyHaltError('BAD_SNAPSHOT', 'unsupported snapshot');
    }
    if (snapshot.seq < minSeq) throw new EmergencyHaltError('SNAPSHOT_REGRESSION', 'snapshot is older than the last known sequence');
    const next = {} as Record<Scope, ScopeState>;
    for (const scope of SCOPES) {
      const s = snapshot.scopes?.[scope];
      if (typeof s !== 'object' || s === null || typeof s.halted !== 'boolean' || !Number.isSafeInteger(s.episode) || s.episode < 0) {
        throw new EmergencyHaltError('BAD_SNAPSHOT', `bad state for ${scope}`);
      }
      if (s.episode > snapshot.seq) throw new EmergencyHaltError('BAD_SNAPSHOT', 'halt episode exceeds snapshot sequence');
      if (!s.halted) {
        if (s.haltedAt !== null || s.engagedBy !== null || s.reason !== null || s.release !== null) {
          throw new EmergencyHaltError('BAD_SNAPSHOT', `bad open state for ${scope}`);
        }
      } else {
        if (!validTime(s.haltedAt) || typeof s.engagedBy !== 'string' || !SAFE_ID.test(s.engagedBy) ||
            typeof s.reason !== 'string' || !SAFE_REASON.test(s.reason) || s.episode === 0) {
          throw new EmergencyHaltError('BAD_SNAPSHOT', `bad halt data for ${scope}`);
        }
        if (s.release !== null) this.verifyRelease(s.release, s.haltedAt, s.engagedBy);
      }
      next[scope] = structuredClone(s);
    }
    this.scopes = next;
    this.seq = snapshot.seq;
  }

  private verifyRelease(request: ReleaseRequest, haltedAt: number, engager: string): void {
    const invalid = () => new EmergencyHaltError('BAD_SNAPSHOT', 'bad release request');
    if (typeof request !== 'object' || request === null || !validTime(request.openedAt) ||
        request.openedAt - haltedAt < this.cfg.minHaltMs || !Array.isArray(request.approvals) ||
        request.approvals.length === 0 || request.approvals[0]?.actorId !== request.requestedBy ||
        request.approvals[0]?.at !== request.openedAt) throw invalid();
    const actors = new Set<string>();
    let last = request.openedAt;
    for (const approval of request.approvals) {
      if (typeof approval !== 'object' || approval === null || typeof approval.actorId !== 'string' ||
          !SAFE_ID.test(approval.actorId) || approval.actorId === engager || actors.has(approval.actorId) ||
          !MAY_RELEASE.includes(approval.role) || !validTime(approval.at) || approval.at < last ||
          approval.at - request.openedAt > this.cfg.releaseTtlMs) throw invalid();
      actors.add(approval.actorId);
      last = approval.at;
    }
  }
}
