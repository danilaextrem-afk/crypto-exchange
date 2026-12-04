import { randomUUID } from 'node:crypto';
import type { Clock } from '../common/clock.ts';
import { AppError, ErrorCodes } from '../common/errors.ts';
import type { Logger } from '../common/logger.ts';
import type { OutboundHttp } from '../common/outbound-http.ts';
import type { SupportConfig } from '../config/config.ts';
import type { SupportStatus, SupportTicket, TicketCategory } from '../contracts/api-types.ts';
import type { Database } from '../db/database.ts';
import { classifySupportText } from './support-classifier.ts';

interface Row {
  id: string;
  category: string;
  subject: string;
  message: string;
  status: string;
  staff_reply: string | null;
  attempts?: number;
  created_at: number;
  updated_at: number;
}

const MAX_OPEN_PER_DAY = 10;
/** Delivery is retried with growing pauses (5 min, 10 min, … up to 6 h); after this many attempts the ticket fails. */
const MAX_ATTEMPTS = 8;

/** Ticket text as forwarded to the helpdesk: no control, bidi or other invisible characters. */
// eslint-disable-next-line no-control-regex -- removing control characters is the purpose of this pattern
export const sanitizeSupportText = (text: string) => text.normalize('NFC').replace(/\p{Cf}/gu, '').replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '');

function toView(row: Row): SupportTicket {
  return {
    id: row.id,
    category: row.category as TicketCategory,
    subject: row.subject,
    message: row.message,
    ...(row.staff_reply === null ? {} : { staffReply: row.staff_reply }),
    status: row.status === 'forwarded' || row.status === 'failed' ? row.status : 'pending',
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/**
 * Support tickets. A ticket is stored in the database and forwarded to the support team's system
 * (SUPPORT_WEBHOOK_URL: a helpdesk or chat webhook that accepts JSON). Staff can also reply
 * from the admin panel. Tickets that could not be delivered stay `pending` and are retried.
 */
export class SupportService {
  private readonly db: Database;
  private readonly config: SupportConfig;
  private readonly http: OutboundHttp;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly newId: () => string;
  private retryTimer: unknown = null;

  constructor(options: { db: Database; config: SupportConfig; http: OutboundHttp; clock: Clock; logger: Logger; idFactory?: () => string }) {
    this.db = options.db;
    this.config = options.config;
    this.http = options.http;
    this.clock = options.clock;
    this.logger = options.logger;
    this.newId = options.idFactory ?? (() => randomUUID());
  }

  /**
   * Tickets are always accepted and stored (Phase 9). Without SUPPORT_WEBHOOK_URL no operator is
   * connected: the ticket honestly stays «ожидает обработки» and is delivered once a helpdesk is set.
   */
  status(aiAvailable: boolean): SupportStatus {
    return { ticketsEnabled: true, operatorConnected: this.config.webhookUrl !== undefined, email: this.config.email ?? null, aiAvailable, helpCenter: true };
  }

  list(userId: string): SupportTicket[] {
    return this.db.all<Row>('SELECT * FROM support_tickets WHERE user_id = ? ORDER BY seq DESC LIMIT 100', userId).map(toView);
  }

  async create(userId: string, email: string, input: { category?: TicketCategory | undefined; subject: string; message: string }): Promise<SupportTicket> {
    const category = input.category ?? classifySupportText(`${input.subject}\n${input.message}`).category;
    const now = this.clock.now();
    const today = Number(
      this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM support_tickets WHERE user_id = ? AND created_at > ?', userId, now - 86_400_000)?.n ?? 0,
    );
    if (today >= MAX_OPEN_PER_DAY) throw new AppError(ErrorCodes.LIMIT_REACHED, 'Слишком много обращений за сутки', 429, { retryAfterMs: 3_600_000 });
    const id = `tkt_${this.newId()}`;
    this.db.run(
      "INSERT INTO support_tickets (id, user_id, category, subject, message, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)",
      id,
      userId,
      category,
      sanitizeSupportText(input.subject),
      sanitizeSupportText(input.message),
      now,
      now,
    );
    if (this.config.webhookUrl !== undefined) await this.forward(id, userId, email);
    else this.logger.info('Support ticket stored; no operator connected (SUPPORT_WEBHOOK_URL is not set)', { ticketId: id, category });
    return toView(this.require(userId, id));
  }

  /** Retries delivery of pending tickets every 5 minutes. */
  start(): void {
    if (this.config.webhookUrl === undefined || this.retryTimer !== null) return;
    this.retryTimer = this.clock.setInterval(() => void this.retryPending(), 300_000);
  }

  stop(): void {
    if (this.retryTimer !== null) this.clock.clearInterval(this.retryTimer);
    this.retryTimer = null;
  }

  async retryPending(): Promise<number> {
    // Due tickets first: one that keeps failing waits longer and can not hold back newer ones.
    const rows = this.db.all<{ id: string; user_id: string; email: string }>(
      "SELECT t.id, t.user_id, u.email FROM support_tickets t JOIN users u ON u.id = t.user_id WHERE t.status = 'pending' AND t.next_attempt_at <= ? ORDER BY t.next_attempt_at, t.seq LIMIT 20",
      this.clock.now(),
    );
    let delivered = 0;
    for (const row of rows) if (await this.forward(row.id, row.user_id, row.email)) delivered += 1;
    return delivered;
  }

  private async forward(id: string, userId: string, email: string): Promise<boolean> {
    const url = this.config.webhookUrl;
    const row = this.db.get<Row>('SELECT * FROM support_tickets WHERE id = ?', id);
    if (url === undefined || row === undefined) return false;
    try {
      const response = await this.http.request('POST', url, {
        timeoutMs: 5_000,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'veltrix.support_ticket',
          ticketId: row.id,
          userId,
          replyTo: email,
          category: row.category,
          subject: row.subject,
          message: row.message,
          createdAt: new Date(Number(row.created_at)).toISOString(),
        }),
      });
      if (response.status < 200 || response.status >= 300) {
        // 4xx other than 408/429: the helpdesk refuses this ticket for good, retrying will not help.
        const permanent = response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429;
        this.deliveryFailed(id, row, permanent, `HTTP ${response.status}`);
        return false;
      }
      this.db.run("UPDATE support_tickets SET status = 'forwarded', updated_at = ? WHERE id = ?", this.clock.now(), id);
      return true;
    } catch (error) {
      this.deliveryFailed(id, row, false, error instanceof Error ? error.message : 'unknown');
      return false;
    }
  }

  private deliveryFailed(id: string, row: Row, permanent: boolean, reason: string): void {
    const attempts = Number(row.attempts ?? 0) + 1;
    const now = this.clock.now();
    if (permanent || attempts >= MAX_ATTEMPTS) {
      this.db.run("UPDATE support_tickets SET status = 'failed', attempts = ?, updated_at = ? WHERE id = ?", attempts, now, id);
      this.logger.error('Support ticket could not be delivered', { ticketId: id, attempts, reason });
      return;
    }
    const pause = Math.min(6 * 3_600_000, 300_000 * 2 ** (attempts - 1));
    this.db.run('UPDATE support_tickets SET attempts = ?, next_attempt_at = ?, updated_at = ? WHERE id = ?', attempts, now + pause, now, id);
    this.logger.warn('Support ticket not delivered yet', { ticketId: id, attempts, reason });
  }

  private require(userId: string, id: string): Row {
    const row = this.db.get<Row>('SELECT * FROM support_tickets WHERE id = ? AND user_id = ?', id, userId);
    if (row === undefined) throw new AppError(ErrorCodes.NOT_FOUND, 'Ticket not found', 404);
    return row;
  }
}
