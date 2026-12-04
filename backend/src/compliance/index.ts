/**
 * COMPLIANCE LAYER (KYC / AML readiness) — public surface.
 *
 * This layer makes the platform READY for identity checks, sanctions screening and consent records.
 * It does NOT make anything legal: no licence, provider contract or regulator approval exists or is
 * claimed, and the texts and retention periods are placeholders until legal counsel sets them.
 *
 * ---------------------------------------------------------------------------------------------
 * THE PORT FOR LIVE-TRADING CODE (backend/src/live-trading/)
 * ---------------------------------------------------------------------------------------------
 *   import type { ComplianceGate, ComplianceAction } from '../compliance/index.ts';
 *
 *   interface ComplianceGate {
 *     evaluate(userId: string, action: ComplianceAction, context?: { ip?: string | null }): GateDecision;
 *   }
 *   type ComplianceAction = 'live.link_account' | 'live.trade_spot' | 'live.trade_derivatives';
 *   type GateDecision =
 *     | { allowed: true;  action; evaluatedAt: number }
 *     | { allowed: false; action; evaluatedAt: number; reasons: readonly DenyReason[] };
 *
 * Rules for callers:
 *  1. Call `evaluate` BEFORE every live action (linking a broker account, every order). Synchronous,
 *     never throws; an internal failure is `{ allowed: false, reasons: ['GATE_ERROR'] }`.
 *  2. Proceed ONLY on `allowed === true`. There is no "soft" deny and no override.
 *  3. Pass `context.ip` only as the address the HTTP API resolved (trusted proxy chain applied). It is
 *     used as an additional deny signal; it never grants anything. Do not build this value yourself
 *     from headers, and never add logic that helps a user appear to be in another place.
 *  4. For orders, after an allow, also call `TransactionMonitor.assessOrder(...)` (limits / velocity).
 *  5. `reasons` are for your code and logs. Do NOT show AML-related reasons to the user: use
 *     `toPublicReasons(reasons)`, which folds them into the neutral `ACCOUNT_UNDER_REVIEW`.
 *  6. The default wiring denies everything (`COMPLIANCE_LIVE_ENABLED=false`, Null providers).
 *     Within the app obtain the gate from `app.compliance.gate`; with no compliance wiring at all use
 *     `new DenyAllGate()`.
 */
export type { ComplianceAction, ComplianceGate, DenyReason, GateContext, GateDecision, PublicDenyReason } from './gate.ts';
export { COMPLIANCE_ACTIONS, DENY_REASONS, DenyAllGate, toPublicReasons } from './gate.ts';
export type { LiveOrderIntent, MonitorDecision, MonitorReason, TransactionMonitor } from './monitoring.ts';
export { DenyAllMonitor } from './monitoring.ts';
export type { ComplianceConfig } from './config.ts';
export { defaultComplianceConfig } from './config.ts';
export type { ComplianceBundle, ComplianceProviders, CreateComplianceOptions } from './compliance-service.ts';
export { createCompliance, defaultProviders, DENY_EVERYTHING } from './compliance-service.ts';
export type { GeoIpProvider, KycLevel, KycProvider, KycSession, KycStatus, KycWebhookEvent, SanctionsScreeningProvider, ScreeningOutcome, ScreeningSubject } from './providers.ts';
export { KYC_LEVELS, KYC_STATUSES, KycProviderError, KycWebhookError, NullGeoIpProvider, NullKycProvider, NullScreeningProvider } from './providers.ts';
export { signWebhook, verifyWebhookSignature, WebhookSignatureError } from './webhook-signature.ts';
export type { ConsentDocument, ConsentKey } from './consent.ts';
export { CONSENT_KEYS, DEFAULT_CONSENT_DOCUMENTS, REQUIRED_CONSENTS } from './consent.ts';
export { CASE_KINDS, CASE_STATUSES, DECISION_REASON_CODES } from './cases.ts';
