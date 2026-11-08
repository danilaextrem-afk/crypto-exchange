import { randomUUID } from 'node:crypto';
import type { Clock } from '../common/clock.ts';
import type { NotificationKind, NotificationList, NotificationView } from '../contracts/api-types.ts';
import type { Database } from '../db/database.ts';

interface Row {
  seq: number;
  id: string;
  kind: string;
  title: string;
  body: string;
  data: string;
  created_at: number;
  read_at: number | null;
}

/** Most recent notifications kept per user; older ones are removed when new ones arrive. */
const KEEP_PER_USER = 500;

function toView(row: Row): NotificationView {
  let data: Record<string, string>;
  try {
    data = JSON.parse(row.data) as Record<string, string>;
  } catch {
    data = {};
  }
  return {
    id: row.id,
    kind: row.kind as NotificationKind,
    title: row.title,
    body: row.body,
    data,
    createdAt: Number(row.created_at),
    readAt: row.read_at === null ? null : Number(row.read_at),
  };
}

/**
 * In-app notification center (stored in the database). Producers: demo order fills, triggered
 * price alerts, security events. `create` is synchronous so it can run inside the producer's
 * transaction: a notification exists if and only if the event that caused it was committed.
 */
export class NotificationsService {
  private readonly db: Database;
  private readonly clock: Clock;
  private readonly newId: () => string;

  constructor(options: { db: Database; clock: Clock; idFactory?: () => string }) {
    this.db = options.db;
    this.clock = options.clock;
    this.newId = options.idFactory ?? (() => randomUUID());
  }

  create(userId: string, input: { kind: NotificationKind; title: string; body: string; data?: Record<string, string> }): NotificationView {
    const id = `ntf_${this.newId()}`;
    const now = this.clock.now();
    this.db.run(
      'INSERT INTO notifications (id, user_id, kind, title, body, data, created_at, read_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)',
      id,
      userId,
      input.kind,
      input.title.slice(0, 120),
      input.body.slice(0, 500),
      JSON.stringify(input.data ?? {}),
      now,
    );
    this.db.run(
      'DELETE FROM notifications WHERE user_id = ? AND seq <= (SELECT seq FROM notifications WHERE user_id = ? ORDER BY seq DESC LIMIT 1 OFFSET ?)',
      userId,
      userId,
      KEEP_PER_USER,
    );
    return { id, kind: input.kind, title: input.title.slice(0, 120), body: input.body.slice(0, 500), data: input.data ?? {}, createdAt: now, readAt: null };
  }

  list(userId: string, options: { limit: number; before: number | null; unreadOnly: boolean }): NotificationList {
    const rows = this.db.all<Row>(
      `SELECT seq, id, kind, title, body, data, created_at, read_at FROM notifications
       WHERE user_id = ? AND seq < ? ${options.unreadOnly ? 'AND read_at IS NULL' : ''}
       ORDER BY seq DESC LIMIT ?`,
      userId,
      options.before ?? Number.MAX_SAFE_INTEGER,
      options.limit + 1,
    );
    const page = rows.slice(0, options.limit);
    const last = page[page.length - 1];
    return {
      items: page.map(toView),
      nextCursor: rows.length > options.limit && last !== undefined ? String(last.seq) : null,
      unreadCount: this.unreadCount(userId),
    };
  }

  unreadCount(userId: string): number {
    return Number(this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL', userId)?.n ?? 0);
  }

  /** Marks the given notifications (or all) as read. Only the caller's own notifications are touched. */
  markRead(userId: string, ids: readonly string[] | 'all'): number {
    const now = this.clock.now();
    if (ids === 'all') return this.db.run('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL', now, userId).changes;
    let changed = 0;
    this.db.transaction(() => {
      for (const id of ids) changed += this.db.run('UPDATE notifications SET read_at = ? WHERE user_id = ? AND id = ? AND read_at IS NULL', now, userId, id).changes;
    });
    return changed;
  }
}
