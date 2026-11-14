/**
 * The compliance gate: the one small interface the live-trading code depends on.
 * See index.ts for the contract; this file only holds the types and the deny-everything gate.
 */

/** What the caller wants to do. Every live (real-money) action must ask the gate first. */
export const COMPLIANCE_ACTIONS = ['live.link_account', 'live.trade_spot', 'live.trade_derivatives'] as const;
export type ComplianceAction = (typeof COMPLIANCE_ACTIONS)[number];

/**
 * Machine-readable reasons for a refusal. Stable: new reasons may be added, existing ones are never
 * renamed or re-purposed. A refusal carries every reason that applies, not only the first.
 */
export const DENY_REASONS = [
  // master switch and internal failures
  'LIVE_TRADING_DISABLED',
  'GATE_ERROR',
  'USER_NOT_FOUND',
  'ACCOUNT_SUSPENDED',
  'ACCOUNT_RESTRICTED',
  // identity verification
  'KYC_NOT_STARTED',
  'KYC_PENDING',
  'KYC_REJECTED',
  'KYC_EXPIRED',
  'KYC_LEVEL_INSUFFICIENT',
  // age (taken from the KYC result only; a self-declared age never counts)
  'AGE_NOT_VERIFIED',
  // geography
  'JURISDICTION_UNKNOWN',
  'JURISDICTION_NOT_ALLOWED',
  'JURISDICTION_DENIED',
  'GEO_IP_DENIED',
  'GEO_IP_LOOKUP_FAILED',
  // AML / sanctions (internal: never shown to the user as such, see toPublicReasons)
  'SANCTIONS_NOT_SCREENED',
  'SANCTIONS_SCREENING_STALE',
  'SANCTIONS_REVIEW_PENDING',
  'SANCTIONS_MATCH',
  'COMPLIANCE_CASE_OPEN',
  'MONITORING_NOT_CONFIGURED',
  // consent and disclosures
  'CONSENT_MISSING',
  'CONSENT_OUTDATED',
] as const;
export type DenyReason = (typeof DENY_REASONS)[number];

export interface GateContext {
  /**
   * The client address as the API determined it (the trusted proxy chain applied). Used only as an
   * additional DENY signal. Never pass a value taken from a request header or body by other means.
   */
  readonly ip?: string | null;
}

export type GateDecision =
  | { readonly allowed: true; readonly action: ComplianceAction; readonly evaluatedAt: number }
  | { readonly allowed: false; readonly action: ComplianceAction; readonly evaluatedAt: number; readonly reasons: readonly DenyReason[] };

export interface ComplianceGate {
  /** Never throws: an internal failure is a refusal with reason GATE_ERROR. */
  evaluate(userId: string, action: ComplianceAction, context?: GateContext): GateDecision;
}

/** Reasons the user may be told. Everything about AML review is shown as ACCOUNT_UNDER_REVIEW (no tipping off). */
export type PublicDenyReason = Exclude<DenyReason, 'SANCTIONS_NOT_SCREENED' | 'SANCTIONS_SCREENING_STALE' | 'SANCTIONS_REVIEW_PENDING' | 'SANCTIONS_MATCH' | 'COMPLIANCE_CASE_OPEN' | 'ACCOUNT_RESTRICTED' | 'GATE_ERROR'> | 'ACCOUNT_UNDER_REVIEW';

const INTERNAL_ONLY: ReadonlySet<DenyReason> = new Set<DenyReason>(['SANCTIONS_NOT_SCREENED', 'SANCTIONS_SCREENING_STALE', 'SANCTIONS_REVIEW_PENDING', 'SANCTIONS_MATCH', 'COMPLIANCE_CASE_OPEN', 'ACCOUNT_RESTRICTED', 'GATE_ERROR']);

/** What to show to the user: AML/review reasons collapse into one neutral reason. */
export function toPublicReasons(reasons: readonly DenyReason[]): PublicDenyReason[] {
  const out = new Set<PublicDenyReason>();
  for (const reason of reasons) out.add(INTERNAL_ONLY.has(reason) ? 'ACCOUNT_UNDER_REVIEW' : (reason as PublicDenyReason));
  return [...out];
}

export function deny(action: ComplianceAction, reasons: readonly DenyReason[], at: number): GateDecision {
  return { allowed: false, action, evaluatedAt: at, reasons: [...new Set(reasons)] };
}

/** The default wiring: nothing live is ever allowed. */
export class DenyAllGate implements ComplianceGate {
  private readonly now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  evaluate(_userId: string, action: ComplianceAction): GateDecision {
    return deny(action, ['LIVE_TRADING_DISABLED'], this.now());
  }
}
