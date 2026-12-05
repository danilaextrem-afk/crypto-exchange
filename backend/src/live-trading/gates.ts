/**
 * Activation gates of LIVE trading — defence in depth. ALL must hold, they are evaluated on EVERY LIVE
 * request (nothing is cached), and every one of them defaults to CLOSED:
 *
 *   global : LIVE_TRADING_ENABLED=true
 *            a signed-off gates file listing the six release gates (Technical, Security, Financial,
 *            Integration, Legal, Operations), each PASSED with evidence and an unexpired signoff
 *            admin flag live_trading (changed only with password re-check + audit)
 *   user   : a linked venue account (except for the link request itself)
 *            two-factor sign-in (TOTP) or a passkey
 *            the ComplianceGate of src/compliance allows THIS action (KYC, age, sanctions screening,
 *            consents, and the jurisdiction allow-list COMPLIANCE_ALLOWED_COUNTRIES — empty = nobody);
 *            its default wiring DENIES everybody
 *
 * When a gate is closed the caller answers 403 LIVE_TRADING_CLOSED with the reasons and sends nothing to
 * the venue. Reasons are machine-readable codes; they never contain secrets.
 */
import { createHash, createPublicKey, verify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { LiveConfig } from '../config/config.ts';
import { complianceRefusal } from './compliance.ts';
import type { ComplianceAction, ComplianceGate, PublicDenyReason } from './compliance.ts';

export const RELEASE_GATES = ['technical', 'security', 'financial', 'integration', 'legal', 'operations'] as const;
export type ReleaseGate = (typeof RELEASE_GATES)[number];

export type GateCode =
  | 'LIVE_ENV_DISABLED'
  | 'GATES_FILE_MISSING'
  | 'GATES_FILE_INVALID'
  | 'GATES_FILE_HASH_MISMATCH'
  | 'GATES_PUBLIC_KEY_MISSING'
  | 'GATES_SIGNATURE_MISSING'
  | 'GATES_SIGNATURE_INVALID'
  | 'GATES_ENV_MISMATCH'
  | 'GATES_AUTHORITY_INVALID'
  | 'GATES_APPROVAL_INVALID'
  | 'GATES_SEQUENCE_BELOW_FLOOR'
  | 'GATES_SEQUENCE_REJECTED'
  | 'GATES_SEQUENCE_UNAVAILABLE'
  | 'GATE_NOT_PASSED'
  | 'FLAG_LIVE_TRADING_OFF'
  | 'ACCOUNT_NOT_LINKED'
  | 'STRONG_AUTH_REQUIRED'
  | 'COMPLIANCE_DENIED';

export interface GateReason {
  readonly code: GateCode;
  readonly gate?: ReleaseGate;
  /** For COMPLIANCE_DENIED: the compliance layer's public reasons (e.g. KYC_NOT_STARTED, JURISDICTION_NOT_ALLOWED). */
  readonly compliance?: readonly PublicDenyReason[];
}

export interface GateResult {
  readonly open: boolean;
  readonly reasons: readonly GateReason[];
}

export interface ReleaseGateView {
  readonly gate: ReleaseGate;
  readonly passed: boolean;
  readonly signedAt: string | null;
}

type AcceptSequence = (environment: LiveConfig['venueEnv'], sequence: number, digest: string) => boolean;

export interface GateDeps {
  readonly config: LiveConfig | undefined;
  readonly liveFlagOn: () => boolean;
  readonly hasActiveLink: (userId: string) => boolean;
  /** Two-factor sign-in (TOTP) or a usable passkey. */
  /** THIS session was authenticated with a second factor (TOTP step or passkey), not merely enrolled. */
  readonly strongAuth: (userId: string, sessionId: string) => boolean;
  readonly compliance: ComplianceGate;
  readonly now: () => number;
  readonly acceptSequence: AcceptSequence;
  /** Tests replace the file system. */
  readonly readFile?: (path: string) => string | null;
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::(\d{2})(?:\.(\d{1,3}))?)?Z$/;

function parseApprovalTime(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const iso = ISO.exec(value);
  if (iso === null || iso[0] !== value) return null;
  const seconds = iso[1] ?? '00';
  const millis = (iso[2] ?? '').padEnd(3, '0');
  const canonical = `${value.slice(0, 16)}:${seconds}.${millis}Z`;
  const time = Date.parse(canonical);
  // Date.parse can roll invalid calendar dates into the next month.
  return Number.isFinite(time) && new Date(time).toISOString() === canonical ? time : null;
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

const SIGNATURE = /^[A-Za-z0-9+/=_-]{40,200}\s*$/;

function ed25519Key(input: string): KeyObject | null {
  try {
    const key = createPublicKey({ key: Buffer.from(input, 'base64'), format: 'der', type: 'spki' });
    return key.asymmetricKeyType === 'ed25519' ? key : null;
  } catch {
    return null;
  }
}

function verifiesSignature(bytes: Buffer, key: KeyObject, signature: string): boolean {
  try {
    return verify(null, bytes, key, Buffer.from(signature.trim(), 'base64'));
  } catch {
    return false;
  }
}

function readAuthority(text: string | null): { key: KeyObject; minimumSequence: number } | null {
  if (text === null || text.length > 2_048) return null;
  try {
    const data: unknown = JSON.parse(text);
    if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
    const { publicKey, minimumSequence } = data as Record<string, unknown>;
    if (typeof minimumSequence !== 'number' || !Number.isSafeInteger(minimumSequence) || minimumSequence < 1 ||
        typeof publicKey !== 'string') return null;
    const key = ed25519Key(publicKey);
    return key === null ? null : { key, minimumSequence };
  } catch {
    return null;
  }
}

/** Parses the gates file; returns per-gate results or a file-level reason. */
export function readReleaseGates(config: LiveConfig, now: number, acceptSequence: AcceptSequence, read: (path: string) => string | null = readText): { views: ReleaseGateView[]; reasons: GateReason[] } {
  const closedAll = (code: GateCode): { views: ReleaseGateView[]; reasons: GateReason[] } => ({ views: RELEASE_GATES.map((gate) => ({ gate, passed: false, signedAt: null })), reasons: [{ code }] });
  if (config.gatesFile === undefined) return closedAll('GATES_FILE_MISSING');
  const text = read(config.gatesFile);
  if (text === null) return closedAll('GATES_FILE_MISSING');
  if (text.length > 200_000) return closedAll('GATES_FILE_INVALID');
  const digest = createHash('sha256').update(text, 'utf8').digest('hex');
  if (config.gatesFileSha256 !== undefined && digest !== config.gatesFileSha256) return closedAll('GATES_FILE_HASH_MISMATCH');
  // A detached Ed25519 signature over the exact file bytes, verified with the configured public key.
  if (config.gatesPublicKey === undefined) return closedAll('GATES_PUBLIC_KEY_MISSING');
  const signature = read(config.gatesSignatureFile ?? `${config.gatesFile}.sig`);
  if (signature === null || !SIGNATURE.test(signature)) return closedAll('GATES_SIGNATURE_MISSING');
  const bytes = Buffer.from(text, 'utf8');
  const primaryKey = ed25519Key(config.gatesPublicKey);
  if (primaryKey === null || !verifiesSignature(bytes, primaryKey, signature)) return closedAll('GATES_SIGNATURE_INVALID');
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return closedAll('GATES_FILE_INVALID');
  }
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) return closedAll('GATES_FILE_INVALID');
  const root = doc as Record<string, unknown>;
  const sequence = root.sequence;
  if (root.version !== 1 || root.venue !== 'bybit' || typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 1) return closedAll('GATES_FILE_INVALID');
  if (root.venueEnv !== config.venueEnv) return closedAll('GATES_ENV_MISMATCH');
  if (config.venueEnv === 'mainnet' || config.gatesAuthorityFile !== undefined) {
    const authority = readAuthority(config.gatesAuthorityFile === undefined ? null : read(config.gatesAuthorityFile));
    if (authority === null || authority.key.equals(primaryKey)) return closedAll('GATES_AUTHORITY_INVALID');
    const approval = read(`${config.gatesFile}.approval.sig`);
    if (approval === null || !SIGNATURE.test(approval) || !verifiesSignature(bytes, authority.key, approval)) return closedAll('GATES_APPROVAL_INVALID');
    if (sequence < authority.minimumSequence) return closedAll('GATES_SEQUENCE_BELOW_FLOOR');
  }
  const gates = root.gates;
  if (typeof gates !== 'object' || gates === null || Array.isArray(gates)) return closedAll('GATES_FILE_INVALID');
  // Record even a newer signed denial, so it remains authoritative after a file replacement.
  try {
    if (!acceptSequence(config.venueEnv, sequence, digest)) return closedAll('GATES_SEQUENCE_REJECTED');
  } catch {
    return closedAll('GATES_SEQUENCE_UNAVAILABLE');
  }
  const views: ReleaseGateView[] = [];
  const reasons: GateReason[] = [];
  for (const gate of RELEASE_GATES) {
    const value = (gates as Record<string, unknown>)[gate];
    // A correctly signed document can still contain malformed entries. Reject them as a closed gate.
    const entry = typeof value === 'object' && value !== null && !Array.isArray(value)
      ? value as Record<string, unknown>
      : undefined;
    const evidence = entry?.evidence;
    const signedAt = typeof entry?.signedAt === 'string' ? entry.signedAt : null;
    const signingTime = parseApprovalTime(signedAt);
    const expiryTime = parseApprovalTime(entry?.expiresAt);
    const passed =
      entry !== undefined &&
      entry.status === 'PASSED' &&
      Array.isArray(evidence) &&
      evidence.length > 0 &&
      evidence.every((e) => typeof e === 'string' && e.trim().length >= 3 && e.length <= 500) &&
      typeof entry.signedBy === 'string' &&
      entry.signedBy.trim().length >= 2 &&
      entry.signedBy.length <= 100 &&
      signingTime !== null && signingTime <= now &&
      expiryTime !== null && now < expiryTime;
    views.push({ gate, passed, signedAt: passed ? signedAt : null });
    if (!passed) reasons.push({ code: 'GATE_NOT_PASSED', gate });
  }
  return { views, reasons };
}

export class LiveGates {
  private readonly d: GateDeps;

  constructor(deps: GateDeps) {
    this.d = deps;
  }

  /** Global gates (env, signed-off release gates, admin flag). */
  global(): GateResult & { releaseGates: ReleaseGateView[] } {
    const reasons: GateReason[] = [];
    const config = this.d.config;
    if (config === undefined || !config.enabled) reasons.push({ code: 'LIVE_ENV_DISABLED' });
    const release = config === undefined ? { views: RELEASE_GATES.map((gate) => ({ gate, passed: false, signedAt: null })), reasons: [{ code: 'GATES_FILE_MISSING' as const }] } : readReleaseGates(config, this.d.now(), this.d.acceptSequence, this.d.readFile);
    reasons.push(...release.reasons);
    if (!this.d.liveFlagOn()) reasons.push({ code: 'FLAG_LIVE_TRADING_OFF' });
    return { open: reasons.length === 0, reasons, releaseGates: release.views };
  }

  /**
   * The narrower check for RISK-REDUCING calls on orders that already exist (cancel, and the status
   * query that follows it): LIVE switched on in the environment and a valid signed gates file. The admin
   * flag (kill switch) and the per-user gates do not stop a user from cancelling an order placed earlier.
   */
  cancelPath(): GateResult {
    const config = this.d.config;
    const reasons: GateReason[] = [];
    if (config === undefined || !config.enabled) reasons.push({ code: 'LIVE_ENV_DISABLED' });
    else reasons.push(...readReleaseGates(config, this.d.now(), this.d.acceptSequence, this.d.readFile).reasons);
    return { open: reasons.length === 0, reasons };
  }

  /** Whether this session carries a second-factor / passkey authentication (step-up for critical LIVE actions). */
  sessionStrong(userId: string, sessionId: string): boolean {
    return this.d.strongAuth(userId, sessionId);
  }

  /** Global + per-user gates for one action. `requireLink` is false only for the request that creates the link. */
  forUser(userId: string, options: { requireLink: boolean; action: ComplianceAction; sessionId: string; ip?: string | null }): GateResult {
    const reasons: GateReason[] = [...this.global().reasons];
    if (options.requireLink && !this.d.hasActiveLink(userId)) reasons.push({ code: 'ACCOUNT_NOT_LINKED' });
    if (!this.d.strongAuth(userId, options.sessionId)) reasons.push({ code: 'STRONG_AUTH_REQUIRED' });
    const refused = complianceRefusal(this.d.compliance, userId, options.action, options.ip ?? null);
    if (refused !== null) reasons.push({ code: 'COMPLIANCE_DENIED', compliance: refused });
    return { open: reasons.length === 0, reasons };
  }
}
