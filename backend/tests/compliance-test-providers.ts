/**
 * IN-MEMORY TEST PROVIDERS — FOR TESTS ONLY.
 *
 * These stand in for an identity provider, a sanctions-screening provider and a GeoIP database so that
 * the compliance layer can be exercised end to end. They live in tests/ on purpose: nothing under src/
 * may import this file (tests/compliance-guards.test.ts checks that), and the app refuses providers of
 * kind 'test' when NODE_ENV=production. They approve whatever the test tells them to: never use them
 * for anything but tests.
 */
import type { GeoIpProvider, KycProvider, KycSession, KycWebhookEvent, SanctionsScreeningProvider, ScreeningOutcome, ScreeningResult, ScreeningSubject } from '../src/compliance/providers.ts';
import { KycWebhookError } from '../src/compliance/providers.ts';
import { signWebhook, verifyWebhookSignature, WebhookSignatureError } from '../src/compliance/webhook-signature.ts';

export const TEST_WEBHOOK_SECRET = 'test-only-webhook-secret-0123456789abcdef';
export const SIGNATURE_HEADER = 'x-veltrix-signature';

export interface TestWebhookPayload {
  eventId: string;
  providerRef: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'EXPIRED';
  level?: 'L1' | 'L2' | null;
  country?: string | null;
  ageVerified?: boolean;
  reasonCodes?: string[];
  occurredAt?: number;
  expiresAt?: number | null;
}

export class InMemoryTestKycProvider implements KycProvider {
  readonly name = 'in_memory_test';
  readonly kind = 'test' as const;
  readonly sessions: Array<{ userId: string; providerRef: string; level: string }> = [];
  private counter = 0;
  private readonly secret: string;

  constructor(secret: string = TEST_WEBHOOK_SECRET) {
    this.secret = secret;
  }

  startSession(request: { userId: string; level: 'L1' | 'L2'; correlationId: string }): Promise<KycSession> {
    this.counter += 1;
    const providerRef = `kyc_test_${this.counter}_${request.correlationId.slice(0, 8)}`;
    this.sessions.push({ userId: request.userId, providerRef, level: request.level });
    return Promise.resolve({ providerRef, redirectUrl: `https://kyc.example.invalid/session/${providerRef}`, expiresAt: null });
  }

  parseWebhook(rawBody: string, headers: Readonly<Record<string, string>>): KycWebhookEvent {
    let signedAt: number;
    try {
      signedAt = verifyWebhookSignature([this.secret], rawBody, headers[SIGNATURE_HEADER]);
    } catch (error) {
      throw new KycWebhookError(error instanceof WebhookSignatureError ? error.code : 'BAD_SIGNATURE');
    }
    let p: Record<string, unknown>;
    try {
      p = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      throw new KycWebhookError('MALFORMED_PAYLOAD');
    }
    if (typeof p.eventId !== 'string' || typeof p.providerRef !== 'string' || typeof p.status !== 'string') throw new KycWebhookError('MALFORMED_PAYLOAD');
    if (!['PENDING', 'APPROVED', 'REJECTED', 'EXPIRED'].includes(p.status)) throw new KycWebhookError('MALFORMED_PAYLOAD');
    return {
      eventId: p.eventId,
      providerRef: p.providerRef,
      status: p.status as KycWebhookEvent['status'],
      level: p.level === 'L1' || p.level === 'L2' ? p.level : null,
      country: typeof p.country === 'string' ? p.country : null,
      ageVerified: p.ageVerified === true,
      reasonCodes: Array.isArray(p.reasonCodes) ? (p.reasonCodes as unknown[]).filter((x): x is string => typeof x === 'string') : [],
      occurredAt: typeof p.occurredAt === 'number' ? p.occurredAt : Date.now(),
      signedAt,
      expiresAt: typeof p.expiresAt === 'number' ? p.expiresAt : null,
    };
  }

  /** A correctly signed delivery for `payload`; `timestampSeconds` lets a test sign an old moment. */
  delivery(payload: TestWebhookPayload, options: { timestampSeconds?: number; secret?: string } = {}): { rawBody: string; headers: Record<string, string> } {
    const rawBody = JSON.stringify(payload);
    const t = options.timestampSeconds ?? Math.floor(Date.now() / 1000);
    return { rawBody, headers: { [SIGNATURE_HEADER]: signWebhook(options.secret ?? this.secret, rawBody, t), 'content-type': 'application/json' } };
  }

  refOf(userId: string): string {
    const found = [...this.sessions].reverse().find((s) => s.userId === userId);
    if (found === undefined) throw new Error('no session for user');
    return found.providerRef;
  }
}

export class InMemoryTestScreeningProvider implements SanctionsScreeningProvider {
  readonly name = 'in_memory_test';
  readonly kind = 'test' as const;
  /** Result per KYC provider reference; anything not listed is CLEAR. */
  readonly results = new Map<string, ScreeningResult>();
  readonly calls: ScreeningSubject[] = [];
  failWith: Error | null = null;

  screen(subject: ScreeningSubject): Promise<ScreeningOutcome> {
    this.calls.push(subject);
    if (this.failWith !== null) return Promise.reject(this.failWith);
    return Promise.resolve({ result: this.results.get(subject.kycProviderRef) ?? 'CLEAR', reference: `scr_${this.calls.length}`, listsVersion: 'test-lists-1', reasonCodes: [] });
  }
}

export class InMemoryTestGeoIpProvider implements GeoIpProvider {
  readonly name = 'in_memory_test';
  readonly kind = 'test' as const;
  readonly countries = new Map<string, string>();
  fail = false;

  lookupCountry(ip: string): string | null {
    if (this.fail) throw new Error('lookup failed');
    return this.countries.get(ip) ?? null;
  }
}
