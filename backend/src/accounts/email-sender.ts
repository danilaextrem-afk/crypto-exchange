import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Logger } from '../common/logger.ts';
import type { OutboundHttp } from '../common/outbound-http.ts';
import type { EmailConfig } from '../config/config.ts';

export interface OutgoingEmail {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  /** Machine-readable kind and code, for the development outbox only. */
  readonly kind: 'verification';
  readonly code: string;
}

export interface EmailSender {
  readonly name: string;
  send(email: OutgoingEmail): Promise<void>;
}

export class EmailNotConfiguredError extends Error {
  constructor() {
    super('E-mail delivery is not configured (EMAIL_PROVIDER)');
    this.name = 'EmailNotConfiguredError';
  }
}

export class EmailDeliveryError extends Error {
  readonly status: number | null;
  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = 'EmailDeliveryError';
    this.status = status;
  }
}

/** Development only: the code goes to the server log (blocked in production by the config). */
class LogSender implements EmailSender {
  readonly name = 'log';
  private readonly logger: Logger;
  constructor(logger: Logger) {
    this.logger = logger;
  }
  async send(email: OutgoingEmail): Promise<void> {
    this.logger.info('DEVELOPMENT e-mail (EMAIL_PROVIDER=log): verification code', { verificationCode: email.code });
  }
}

/** Development and automated tests: one JSON line per e-mail in a local file. */
class OutboxSender implements EmailSender {
  readonly name = 'outbox';
  private readonly path: string;
  constructor(path: string) {
    this.path = path;
  }
  async send(email: OutgoingEmail): Promise<void> {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    appendFileSync(this.path, `${JSON.stringify({ at: Date.now(), to: email.to, subject: email.subject, kind: email.kind, code: email.code })}\n`, { mode: 0o600 });
  }
}

/** Resend (resend.com) e-mail API: POST https://api.resend.com/emails. */
class ResendSender implements EmailSender {
  readonly name = 'resend';
  private readonly http: OutboundHttp;
  private readonly apiKey: string;
  private readonly from: string;
  constructor(http: OutboundHttp, apiKey: string, from: string) {
    this.http = http;
    this.apiKey = apiKey;
    this.from = from;
  }
  async send(email: OutgoingEmail): Promise<void> {
    let response;
    try {
      response = await this.http.request('POST', RESEND_URL, {
        timeoutMs: 10_000,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify({ from: this.from, to: [email.to], subject: email.subject, text: email.text }),
      });
    } catch {
      throw new EmailDeliveryError('E-mail service is not reachable');
    }
    if (response.status < 200 || response.status >= 300) throw new EmailDeliveryError(`E-mail service rejected the message (HTTP ${response.status})`, response.status);
  }
}

/** Your own relay (for example an SMTP bridge): JSON POST {to, subject, text}. */
class WebhookSender implements EmailSender {
  readonly name = 'webhook';
  private readonly http: OutboundHttp;
  private readonly url: string;
  constructor(http: OutboundHttp, url: string) {
    this.http = http;
    this.url = url;
  }
  async send(email: OutgoingEmail): Promise<void> {
    let response;
    try {
      response = await this.http.request('POST', this.url, {
        timeoutMs: 10_000,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ to: email.to, subject: email.subject, text: email.text }),
      });
    } catch {
      throw new EmailDeliveryError('E-mail relay is not reachable');
    }
    if (response.status < 200 || response.status >= 300) throw new EmailDeliveryError(`E-mail relay rejected the message (HTTP ${response.status})`, response.status);
  }
}

class NoSender implements EmailSender {
  readonly name = 'none';
  async send(): Promise<void> {
    throw new EmailNotConfiguredError();
  }
}

export const RESEND_URL = 'https://api.resend.com/emails';

export function createEmailSender(config: EmailConfig, http: OutboundHttp, logger: Logger): EmailSender {
  switch (config.provider) {
    case 'log':
      return new LogSender(logger);
    case 'outbox':
      return new OutboxSender(config.outboxPath ?? './data/outbox.jsonl');
    case 'resend':
      return new ResendSender(http, config.apiKey ?? '', config.from ?? '');
    case 'webhook':
      return new WebhookSender(http, config.webhookUrl ?? '');
    default:
      return new NoSender();
  }
}

export function verificationEmail(to: string, code: string, ttlMinutes: number): OutgoingEmail {
  return {
    to,
    kind: 'verification',
    code,
    subject: `Код подтверждения VeltriX: ${code}`,
    text: [
      'Здравствуйте!',
      '',
      `Ваш код подтверждения почты в VeltriX: ${code}`,
      `Код действует ${ttlMinutes} минут. Введите его в приложении: Профиль → Подтвердить почту.`,
      '',
      'Если вы не регистрировались в VeltriX, просто проигнорируйте это письмо.',
      'Сотрудники VeltriX никогда не спрашивают этот код.',
    ].join('\n'),
  };
}
