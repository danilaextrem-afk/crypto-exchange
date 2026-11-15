import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Signature scheme for webhooks (what a provider adapter can reuse when its provider signs this way):
 *   header value  "t=<unix seconds>,v1=<hex HMAC-SHA256 of '<t>.<raw body>'>"
 * The timestamp is part of the signed text, so it can not be changed to dodge the age check; the age
 * check itself and the replay check (event id) are made by KycService for every provider.
 */
export class WebhookSignatureError extends Error {
  readonly code: 'MISSING_SIGNATURE' | 'MALFORMED_SIGNATURE' | 'BAD_SIGNATURE';

  constructor(code: WebhookSignatureError['code']) {
    super(code);
    this.name = 'WebhookSignatureError';
    this.code = code;
  }
}

export function signWebhook(secret: string, rawBody: string, timestampSeconds: number): string {
  const mac = createHmac('sha256', secret).update(`${timestampSeconds}.${rawBody}`, 'utf8').digest('hex');
  return `t=${timestampSeconds},v1=${mac}`;
}

/**
 * Verifies the header against the raw bytes of the body (never against re-serialised JSON).
 * `secrets` may hold two values while a secret is rotated. Returns the signed timestamp in ms.
 */
export function verifyWebhookSignature(secrets: readonly string[], rawBody: string, header: string | undefined): number {
  if (header === undefined || header === '') throw new WebhookSignatureError('MISSING_SIGNATURE');
  const parts = new Map<string, string[]>();
  for (const piece of header.split(',')) {
    const [key, value] = piece.trim().split('=');
    if (key === undefined || value === undefined || value === '') throw new WebhookSignatureError('MALFORMED_SIGNATURE');
    parts.set(key, [...(parts.get(key) ?? []), value]);
  }
  const t = parts.get('t')?.[0];
  const candidates = parts.get('v1') ?? [];
  if (t === undefined || !/^\d{9,12}$/.test(t) || candidates.length === 0) throw new WebhookSignatureError('MALFORMED_SIGNATURE');
  const activeSecrets = secrets.filter((s) => s !== '');
  let matched = false;
  for (const secret of activeSecrets) {
    const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`, 'utf8').digest();
    for (const candidate of candidates) {
      if (!/^[0-9a-f]{64}$/.test(candidate)) continue;
      if (timingSafeEqual(expected, Buffer.from(candidate, 'hex'))) matched = true;
    }
  }
  if (!matched) throw new WebhookSignatureError('BAD_SIGNATURE');
  return Number(t) * 1000;
}
