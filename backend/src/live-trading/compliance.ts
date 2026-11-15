/**
 * ComplianceGate port. The real implementation (KYC/AML status, sanctions screening, jurisdiction of
 * residence) is built by another team in parallel; until it is wired, the default implementation
 * DENIES everybody, so LIVE stays closed for every user.
 */
export interface ComplianceDecision {
  readonly allowed: boolean;
  /** Machine-readable reason, no personal data. */
  readonly reason: string;
  /** ISO 3166-1 alpha-2 of the user's verified jurisdiction, or null when unknown. */
  readonly jurisdiction: string | null;
}

export interface ComplianceGate {
  check(userId: string): Promise<ComplianceDecision> | ComplianceDecision;
}

export class DenyAllComplianceGate implements ComplianceGate {
  check(): ComplianceDecision {
    return { allowed: false, reason: 'COMPLIANCE_GATE_NOT_IMPLEMENTED', jurisdiction: null };
  }
}
