import { Decimal } from '../common/decimal.ts';

/**
 * Compliance settings. Every default is the restrictive one: nothing live is enabled, nobody is in
 * the allow-list, no limits are set (no limits = no live orders), no provider is configured.
 *
 * The retention periods below are PLACEHOLDERS. They are not legal advice and not a statement about
 * any country's rules: legal counsel must set them per jurisdiction before any real operation.
 */
export interface ComplianceConfig {
  /** Master switch. false = the gate refuses every live action whatever else is true. */
  readonly liveEnabled: boolean;
  /** ISO 3166-1 alpha-2 codes. Empty = nobody is allowed. The country comes from the KYC result only. */
  readonly allowedCountries: readonly string[];
  /** Always wins over the allow-list. Also used for the GeoIP deny signal. */
  readonly deniedCountries: readonly string[];
  readonly kycProvider: 'none';
  readonly screeningProvider: 'none';
  readonly geoIpProvider: 'none';
  /** Shared secret of the signed KYC webhook; empty = the webhook endpoint refuses everything. */
  readonly kycWebhookSecret: string;
  readonly webhookToleranceMs: number;
  /** Used when the provider's result carries no expiry. */
  readonly kycValidityMs: number;
  /** Screening older than this is refreshed by the periodic job. */
  readonly screeningIntervalMs: number;
  /** Screening older than this no longer counts: the gate refuses (SANCTIONS_SCREENING_STALE). */
  readonly screeningMaxAgeMs: number;
  readonly monitor: {
    /** Quote-currency notional limits; 0 = not configured = every live order is refused. */
    readonly maxOrderNotional: Decimal;
    readonly maxDailyNotional: Decimal;
    /** Orders per rolling hour; 0 = not configured. */
    readonly maxOrdersPerHour: number;
  };
  /** PLACEHOLDER retention periods in days (legal must set them). */
  readonly retentionDays: {
    readonly kyc: number;
    readonly aml: number;
    readonly consent: number;
    readonly monitoring: number;
  };
}

/** The age the identity provider must confirm. Fixed: a lower value is never configurable. */
export const MINIMUM_AGE = 18;

const DAY = 86_400_000;

export function defaultComplianceConfig(): ComplianceConfig {
  return {
    liveEnabled: false,
    allowedCountries: [],
    deniedCountries: [],
    kycProvider: 'none',
    screeningProvider: 'none',
    geoIpProvider: 'none',
    kycWebhookSecret: '',
    webhookToleranceMs: 300_000,
    kycValidityMs: 365 * DAY,
    screeningIntervalMs: 24 * 3_600_000,
    screeningMaxAgeMs: 72 * 3_600_000,
    monitor: { maxOrderNotional: Decimal.ZERO, maxDailyNotional: Decimal.ZERO, maxOrdersPerHour: 0 },
    retentionDays: { kyc: 1825, aml: 1825, consent: 1825, monitoring: 365 },
  };
}

/** ISO alpha-2, upper case; returns null for anything else. */
export function normalizeCountry(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const code = value.trim().toUpperCase();
  return /^[A-Z]{2}$/.test(code) ? code : null;
}
