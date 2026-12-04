/**
 * Ports to the outside world: identity verification, sanctions screening, IP geolocation.
 *
 * NO REAL PROVIDER IS CHOSEN OR INTEGRATED. Only the Null implementations ship in src/: they never
 * approve, never clear and never locate anybody. A real adapter is a separate piece of work that needs
 * a provider contract, a data-processing agreement and a legal review (see docs/legal/COMPLIANCE-ARCHITECTURE.md).
 *
 * Privacy rule for every adapter: map the provider's answer to the fields below and DROP everything
 * else. Never keep document images, document numbers, names, dates of birth or addresses.
 */

export const KYC_STATUSES = ['NOT_STARTED', 'PENDING', 'APPROVED', 'REJECTED', 'EXPIRED'] as const;
export type KycStatus = (typeof KYC_STATUSES)[number];

/** L1: identity document + liveness. L2: L1 plus proof of address / source of funds (needed for derivatives). */
export const KYC_LEVELS = ['L1', 'L2'] as const;
export type KycLevel = (typeof KYC_LEVELS)[number];

export type ProviderKind = 'none' | 'test' | 'live';

export interface KycSession {
  /** The provider's own reference for this verification (opaque; the only link to the provider's records). */
  readonly providerRef: string;
  /** Where the user completes the verification (provider-hosted page); null when the provider needs none. */
  readonly redirectUrl: string | null;
  readonly expiresAt: number | null;
}

/** The normalised content of a verified webhook. Nothing personal in it. */
export interface KycWebhookEvent {
  /** Unique per delivery attempt group; the replay guard keys on it. */
  readonly eventId: string;
  readonly providerRef: string;
  readonly status: Exclude<KycStatus, 'NOT_STARTED'>;
  /** Granted level (APPROVED). */
  readonly level: KycLevel | null;
  /** ISO alpha-2 of the country of the verified identity document / residence, as the provider reports it. */
  readonly country: string | null;
  /** The provider confirms the person is at least the minimum age. A date of birth never reaches us. */
  readonly ageVerified: boolean;
  /** Short upper-case codes (A-Z, 0-9, _). Anything else is dropped by the service. */
  readonly reasonCodes: readonly string[];
  /** When the provider made the decision (ms). */
  readonly occurredAt: number;
  /** The timestamp that was covered by the signature (ms); the service refuses old ones. */
  readonly signedAt: number;
  readonly expiresAt: number | null;
}

export class KycProviderError extends Error {
  readonly code: 'NOT_CONFIGURED' | 'UNAVAILABLE';

  constructor(code: KycProviderError['code'], message: string) {
    super(message);
    this.name = 'KycProviderError';
    this.code = code;
  }
}

export type WebhookRejectCode = 'MISSING_SIGNATURE' | 'MALFORMED_SIGNATURE' | 'BAD_SIGNATURE' | 'MALFORMED_PAYLOAD' | 'NOT_CONFIGURED';

export class KycWebhookError extends Error {
  readonly code: WebhookRejectCode;

  constructor(code: WebhookRejectCode) {
    super(code);
    this.name = 'KycWebhookError';
    this.code = code;
  }
}

export interface KycProvider {
  /** Stable identifier stored with every record ("none" for the Null provider). */
  readonly name: string;
  readonly kind: ProviderKind;
  startSession(request: { userId: string; level: KycLevel; correlationId: string }): Promise<KycSession>;
  /**
   * Verifies the signature over the RAW body (headers have lower-case names) and maps the payload.
   * Throws KycWebhookError when the signature or the payload is not acceptable. Must not do I/O.
   */
  parseWebhook(rawBody: string, headers: Readonly<Record<string, string>>): KycWebhookEvent;
}

/** No provider: sessions can not be started and every webhook is refused. Never approves anybody. */
export class NullKycProvider implements KycProvider {
  readonly name = 'none';
  readonly kind = 'none' as const;

  startSession(): Promise<KycSession> {
    return Promise.reject(new KycProviderError('NOT_CONFIGURED', 'No identity verification provider is configured'));
  }

  parseWebhook(): KycWebhookEvent {
    throw new KycWebhookError('NOT_CONFIGURED');
  }
}

// ---------------------------------------------------------------------------------- sanctions screening

export const SCREENING_RESULTS = ['CLEAR', 'POTENTIAL_MATCH', 'MATCH', 'NOT_SCREENED'] as const;
export type ScreeningResult = (typeof SCREENING_RESULTS)[number];

export interface ScreeningSubject {
  readonly userId: string;
  /** The KYC provider's reference: the screening service looks the identity up on its side; we pass no personal data. */
  readonly kycProviderRef: string;
  readonly country: string | null;
}

export interface ScreeningOutcome {
  readonly result: ScreeningResult;
  /** The screening provider's own reference of this check (opaque), if any. */
  readonly reference: string | null;
  /** Version / date of the lists used, as the provider reports it. */
  readonly listsVersion: string | null;
  readonly reasonCodes: readonly string[];
}

export interface SanctionsScreeningProvider {
  readonly name: string;
  readonly kind: ProviderKind;
  screen(subject: ScreeningSubject): Promise<ScreeningOutcome>;
}

/** Screens nobody: the answer is always NOT_SCREENED, which the gate treats as a refusal. */
export class NullScreeningProvider implements SanctionsScreeningProvider {
  readonly name = 'none';
  readonly kind = 'none' as const;

  screen(): Promise<ScreeningOutcome> {
    return Promise.resolve({ result: 'NOT_SCREENED', reference: null, listsVersion: null, reasonCodes: ['PROVIDER_NOT_CONFIGURED'] });
  }
}

// ---------------------------------------------------------------------------------------------- GeoIP

/**
 * IP geolocation is ONLY an additional deny signal: a country on the deny-list refuses an action;
 * a country on the allow-list never grants anything (the allow decision rests on KYC alone).
 * Synchronous on purpose: implement it with a local database file, not a network call.
 * There is, and must never be, any logic here or in the gate that helps a user appear to be elsewhere.
 */
export interface GeoIpProvider {
  readonly name: string;
  readonly kind: ProviderKind;
  /** ISO alpha-2 or null when unknown. */
  lookupCountry(ip: string): string | null;
}

export class NullGeoIpProvider implements GeoIpProvider {
  readonly name = 'none';
  readonly kind = 'none' as const;

  lookupCountry(): string | null {
    return null;
  }
}
