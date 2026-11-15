/**
 * Activation gates of LIVE trading — defence in depth. ALL must hold, they are evaluated on EVERY LIVE
 * request (nothing is cached), and every one of them defaults to CLOSED:
 *
 *   global : LIVE_TRADING_ENABLED=true
 *            a signed-off gates file listing the six release gates (Technical, Security, Financial,
 *            Integration, Legal, Operations), each PASSED with evidence; absent / invalid = closed
 *            admin flag live_trading (changed only with password re-check + audit)
 *   user   : a linked venue account (except for the link request itself)
 *            two-factor sign-in (TOTP) or a passkey
 *            ComplianceGate allows (default implementation DENIES everybody)
 *            the user's jurisdiction (from the ComplianceGate) is on LIVE_ALLOWED_JURISDICTIONS (empty = nobody)
 *
 * When a gate is closed the caller answers 403 LIVE_TRADING_CLOSED with the reasons and sends nothing to
 * the venue. Reasons are machine-readable codes; they never contain secrets.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { LiveConfig } from '../config/config.ts';
import type { ComplianceGate } from './compliance.ts';

export const RELEASE_GATES = ['technical', 'security', 'financial', 'integration', 'legal', 'operations'] as const;
export type ReleaseGate = (typeof RELEASE_GATES)[number];

export type GateCode =
  | 'LIVE_ENV_DISABLED'
  | 'GATES_FILE_MISSING'
  | 'GATES_FILE_INVALID'
  | 'GATES_FILE_HASH_MISMATCH'
  | 'GATES_ENV_MISMATCH'
  | 'GATE_NOT_PASSED'
  | 'FLAG_LIVE_TRADING_OFF'
  | 'ACCOUNT_NOT_LINKED'
  | 'STRONG_AUTH_REQUIRED'
  | 'COMPLIANCE_DENIED'
  | 'JURISDICTION_NOT_ALLOWED';

export interface GateReason {
  readonly code: GateCode;
  readonly gate?: ReleaseGate;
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

export interface GateDeps {
  readonly config: LiveConfig | undefined;
  readonly liveFlagOn: () => boolean;
  readonly hasActiveLink: (userId: string) => boolean;
  /** Two-factor sign-in (TOTP) or a usable passkey. */
  readonly strongAuth: (userId: string) => boolean;
  readonly compliance: ComplianceGate;
  readonly now: () => number;
  /** Tests replace the file system. */
  readonly readFile?: (path: string) => string | null;
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/;

function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/** Parses the gates file; returns per-gate results or a file-level reason. */
export function readReleaseGates(config: LiveConfig, now: number, read: (path: string) => string | null = readText): { views: ReleaseGateView[]; reasons: GateReason[] } {
  const closedAll = (code: GateCode): { views: ReleaseGateView[]; reasons: GateReason[] } => ({ views: RELEASE_GATES.map((gate) => ({ gate, passed: false, signedAt: null })), reasons: [{ code }] });
  if (config.gatesFile === undefined) return closedAll('GATES_FILE_MISSING');
  const text = read(config.gatesFile);
  if (text === null) return closedAll('GATES_FILE_MISSING');
  if (text.length > 200_000) return closedAll('GATES_FILE_INVALID');
  if (config.gatesFileSha256 !== undefined && createHash('sha256').update(text, 'utf8').digest('hex') !== config.gatesFileSha256) return closedAll('GATES_FILE_HASH_MISMATCH');
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return closedAll('GATES_FILE_INVALID');
  }
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) return closedAll('GATES_FILE_INVALID');
  const root = doc as Record<string, unknown>;
  if (root.version !== 1 || root.venue !== 'bybit') return closedAll('GATES_FILE_INVALID');
  if (root.venueEnv !== config.venueEnv) return closedAll('GATES_ENV_MISMATCH');
  const gates = root.gates;
  if (typeof gates !== 'object' || gates === null || Array.isArray(gates)) return closedAll('GATES_FILE_INVALID');
  const views: ReleaseGateView[] = [];
  const reasons: GateReason[] = [];
  for (const gate of RELEASE_GATES) {
    const entry = (gates as Record<string, unknown>)[gate] as Record<string, unknown> | undefined;
    const evidence = entry?.evidence;
    const signedAt = typeof entry?.signedAt === 'string' && ISO.test(entry.signedAt) ? entry.signedAt : null;
    const expiresAt = typeof entry?.expiresAt === 'string' && ISO.test(entry.expiresAt) ? Date.parse(entry.expiresAt) : null;
    const passed =
      entry !== undefined &&
      entry.status === 'PASSED' &&
      Array.isArray(evidence) &&
      evidence.length > 0 &&
      evidence.every((e) => typeof e === 'string' && e.trim().length >= 3 && e.length <= 500) &&
      typeof entry.signedBy === 'string' &&
      entry.signedBy.trim().length >= 2 &&
      entry.signedBy.length <= 100 &&
      signedAt !== null &&
      Date.parse(signedAt) <= now &&
      (entry.expiresAt === undefined || (expiresAt !== null && expiresAt > now));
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
    const release = config === undefined ? { views: RELEASE_GATES.map((gate) => ({ gate, passed: false, signedAt: null })), reasons: [{ code: 'GATES_FILE_MISSING' as const }] } : readReleaseGates(config, this.d.now(), this.d.readFile ?? readText);
    reasons.push(...release.reasons);
    if (!this.d.liveFlagOn()) reasons.push({ code: 'FLAG_LIVE_TRADING_OFF' });
    return { open: reasons.length === 0, reasons, releaseGates: release.views };
  }

  /** Global + per-user gates. `requireLink` is false only for the request that creates the link. */
  async forUser(userId: string, options: { requireLink: boolean }): Promise<GateResult> {
    const reasons: GateReason[] = [...this.global().reasons];
    if (options.requireLink && !this.d.hasActiveLink(userId)) reasons.push({ code: 'ACCOUNT_NOT_LINKED' });
    if (!this.d.strongAuth(userId)) reasons.push({ code: 'STRONG_AUTH_REQUIRED' });
    let decision: { allowed: boolean; jurisdiction: string | null };
    try {
      decision = await this.d.compliance.check(userId);
    } catch {
      decision = { allowed: false, jurisdiction: null };
    }
    if (decision.allowed !== true) reasons.push({ code: 'COMPLIANCE_DENIED' });
    const allowed = this.d.config?.allowedJurisdictions ?? [];
    if (decision.jurisdiction === null || !allowed.includes(decision.jurisdiction.toUpperCase())) reasons.push({ code: 'JURISDICTION_NOT_ALLOWED' });
    return { open: reasons.length === 0, reasons };
  }
}
