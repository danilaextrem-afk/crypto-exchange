import type { Clock } from '../common/clock.ts';
import { Decimal } from '../common/decimal.ts';
import { AppError, ErrorCodes } from '../common/errors.ts';
import { badRequest } from '../common/validate.ts';
import type { DemoOrder, JournalEntry, JournalStats, JournalTagStats, JournalUpdateRequest, Page, TradeEvent } from '../contracts/api-types.ts';
import type { Database } from '../db/database.ts';
import { normalizeOrder } from '../demo-trading/demo-ledger.ts';
import { summarize } from '../portfolio/performance.ts';

/**
 * Phase 11: the trader's journal. Entries are the user's DEMO orders that had a fill; the notes, tags
 * and reasons are the user's own text, stored per order. Figures (P&L, fees) come from the ledger
 * events, never from the client. Text is length-limited and stripped of control characters.
 */
const NOTE_MAX = 2000;
const REASON_MAX = 500;
const TAG_MAX = 24;
const TAGS_MAX = 8;
const TAG_RE = /^[\p{L}\p{N}][\p{L}\p{N} _.+#-]*$/u;
const FIELDS = new Set(['note', 'tags', 'entryReason', 'exitReason']);

interface JournalRow {
  order_id: string;
  note: string | null;
  tags: string;
  entry_reason: string | null;
  exit_reason: string | null;
  updated_at: number;
}

function clean(value: unknown, field: string, max: number): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') throw badRequest(`${field} must be a string or null`);
  // eslint-disable-next-line no-control-regex
  const text = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
  if (text.length > max) throw badRequest(`${field} is longer than ${max} characters`, { field, max });
  return text === '' ? null : text;
}

export function parseJournalUpdate(body: unknown): JournalUpdateRequest {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw badRequest('Body must be a JSON object');
  const record = body as Record<string, unknown>;
  const unknown = Object.keys(record).filter((k) => !FIELDS.has(k));
  if (unknown.length > 0) throw badRequest('Unknown fields in request', { fields: unknown.slice(0, 10) });
  const out: { -readonly [K in keyof JournalUpdateRequest]: JournalUpdateRequest[K] } = {};
  const note = clean(record.note, 'note', NOTE_MAX);
  if (note !== undefined) out.note = note;
  const entry = clean(record.entryReason, 'entryReason', REASON_MAX);
  if (entry !== undefined) out.entryReason = entry;
  const exit = clean(record.exitReason, 'exitReason', REASON_MAX);
  if (exit !== undefined) out.exitReason = exit;
  if (record.tags !== undefined) {
    if (!Array.isArray(record.tags)) throw badRequest('tags must be an array of strings');
    const tags: string[] = [];
    for (const raw of record.tags) {
      if (typeof raw !== 'string') throw badRequest('tags must be an array of strings');
      const tag = raw.trim().toLowerCase();
      if (tag === '') continue;
      if (tag.length > TAG_MAX || !TAG_RE.test(tag)) throw badRequest(`a tag is 1–${TAG_MAX} letters, digits, spaces or _ . + # -`, { tag: tag.slice(0, 40) });
      if (!tags.includes(tag)) tags.push(tag);
    }
    if (tags.length > TAGS_MAX) throw badRequest(`at most ${TAGS_MAX} tags`, { max: TAGS_MAX });
    out.tags = tags;
  }
  return out;
}

/** CSV cell: quoted when needed; a leading = + - @ is neutralised (spreadsheet formula injection). */
export function csvCell(value: string | number | null): string {
  if (value === null) return '';
  let text = String(value);
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(text) && !/^-?\d+(\.\d+)?$/.test(text)) text = `'${text}`;
  return /[",\n\r;]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export class JournalService {
  private readonly db: Database;
  private readonly clock: Clock;
  private readonly events: (userId: string) => TradeEvent[];
  private readonly precision: number;

  constructor(options: { db: Database; clock: Clock; events: (userId: string) => TradeEvent[]; precision: number }) {
    this.db = options.db;
    this.clock = options.clock;
    this.events = options.events;
    this.precision = options.precision;
  }

  private executedOrders(userId: string): DemoOrder[] {
    return this.db
      .all<{ payload: string }>("SELECT payload FROM demo_orders WHERE user_id = ? AND status IN ('FILLED', 'PARTIALLY_FILLED', 'CANCELLED', 'EXPIRED') ORDER BY seq DESC LIMIT 5000", userId)
      .map((r) => normalizeOrder(JSON.parse(r.payload) as DemoOrder))
      .filter((o) => Decimal.parse(o.filledQuantity).isPositive());
  }

  private notes(userId: string): Map<string, JournalRow> {
    return new Map(this.db.all<JournalRow>('SELECT order_id, note, tags, entry_reason, exit_reason, updated_at FROM trade_journal WHERE user_id = ?', userId).map((r) => [r.order_id, r]));
  }

  private entries(userId: string): JournalEntry[] {
    const realized = new Map<string, Decimal>();
    for (const e of this.events(userId)) if (e.realizedPnl !== null) realized.set(e.orderId, (realized.get(e.orderId) ?? Decimal.ZERO).add(Decimal.parse(e.realizedPnl)));
    const notes = this.notes(userId);
    return this.executedOrders(userId).map((o) => {
      const n = notes.get(o.orderId);
      return {
        orderId: o.orderId,
        symbol: o.symbol,
        side: o.side,
        type: o.type,
        status: o.status,
        filledQuantity: o.filledQuantity,
        averagePrice: o.averagePrice,
        notional: o.notional,
        fee: o.fee,
        realizedPnl: realized.get(o.orderId)?.toString() ?? null,
        createdAt: o.createdAt,
        note: n?.note ?? null,
        tags: n === undefined ? [] : (JSON.parse(n.tags) as string[]),
        entryReason: n?.entry_reason ?? null,
        exitReason: n?.exit_reason ?? null,
        journalUpdatedAt: n === undefined ? null : Number(n.updated_at),
      };
    });
  }

  list(userId: string, query: { limit: number; offset: number; symbol: string | null; tag: string | null }): Page<JournalEntry> {
    const all = this.entries(userId).filter((e) => (query.symbol === null || e.symbol === query.symbol) && (query.tag === null || e.tags.includes(query.tag)));
    const items = all.slice(query.offset, query.offset + query.limit);
    return { items, nextCursor: query.offset + query.limit < all.length ? String(query.offset + query.limit) : null };
  }

  get(userId: string, orderId: string): JournalEntry {
    const entry = this.entries(userId).find((e) => e.orderId === orderId);
    if (entry === undefined) throw new AppError(ErrorCodes.NOT_FOUND, 'Journal entry not found: only your orders with a fill can be annotated', 404);
    return entry;
  }

  update(userId: string, orderId: string, change: JournalUpdateRequest): JournalEntry {
    const current = this.get(userId, orderId);
    const next = {
      note: change.note !== undefined ? change.note : current.note,
      tags: change.tags ?? current.tags,
      entryReason: change.entryReason !== undefined ? change.entryReason : current.entryReason,
      exitReason: change.exitReason !== undefined ? change.exitReason : current.exitReason,
    };
    this.db.run(
      `INSERT INTO trade_journal (user_id, order_id, note, tags, entry_reason, exit_reason, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, order_id) DO UPDATE SET note = excluded.note, tags = excluded.tags, entry_reason = excluded.entry_reason, exit_reason = excluded.exit_reason, updated_at = excluded.updated_at`,
      userId,
      orderId,
      next.note,
      JSON.stringify(next.tags),
      next.entryReason,
      next.exitReason,
      this.clock.now(),
    );
    return this.get(userId, orderId);
  }

  remove(userId: string, orderId: string): JournalEntry {
    this.get(userId, orderId);
    this.db.run('DELETE FROM trade_journal WHERE user_id = ? AND order_id = ?', userId, orderId);
    return this.get(userId, orderId);
  }

  /** Results per tag (the user's «strategies») and per pair, from the realized result of sales. */
  stats(userId: string, byPair: JournalStats['byPair']): JournalStats {
    const entries = this.entries(userId);
    const tagOf = new Map(entries.map((e) => [e.orderId, e.tags]));
    const tallies = new Map<string, { orders: Set<string>; buys: number; sells: number; bought: Decimal; sold: Decimal; volume: Decimal; fees: Decimal; realized: Decimal; wins: number; losses: number; grossWin: Decimal; grossLoss: Decimal; best: Decimal | null; worst: Decimal | null }>();
    for (const e of this.events(userId)) {
      for (const tag of tagOf.get(e.orderId) ?? []) {
        const t = tallies.get(tag) ?? { orders: new Set<string>(), buys: 0, sells: 0, bought: Decimal.ZERO, sold: Decimal.ZERO, volume: Decimal.ZERO, fees: Decimal.ZERO, realized: Decimal.ZERO, wins: 0, losses: 0, grossWin: Decimal.ZERO, grossLoss: Decimal.ZERO, best: null, worst: null };
        t.orders.add(e.orderId);
        if (e.side === 'BUY') t.buys += 1;
        else t.sells += 1;
        t.volume = t.volume.add(Decimal.parse(e.notional));
        t.fees = t.fees.add(Decimal.parse(e.fee));
        if (e.realizedPnl !== null) {
          const r = Decimal.parse(e.realizedPnl);
          t.realized = t.realized.add(r);
          if (r.isPositive()) {
            t.wins += 1;
            t.grossWin = t.grossWin.add(r);
          } else if (r.isNegative()) {
            t.losses += 1;
            t.grossLoss = t.grossLoss.add(r.abs());
          }
          t.best = t.best === null || r.gt(t.best) ? r : t.best;
          t.worst = t.worst === null || r.lt(t.worst) ? r : t.worst;
        }
        tallies.set(tag, t);
      }
    }
    const byTag: JournalTagStats[] = [...tallies.entries()].map(([tag, t]) => ({ tag, ...summarize(t, this.precision) })).sort((a, b) => b.orders - a.orders || a.tag.localeCompare(b.tag));
    return { byTag, byPair, entries: entries.length, annotated: entries.filter((e) => e.journalUpdatedAt !== null).length };
  }

  /** CSV (UTF-8 with BOM for spreadsheets, «;»-safe quoting), newest first. */
  exportCsv(userId: string): string {
    const head = ['date_utc', 'order_id', 'symbol', 'side', 'type', 'status', 'filled_quantity', 'average_price', 'notional', 'fee', 'realized_pnl', 'tags', 'entry_reason', 'exit_reason', 'note'];
    const lines = this.entries(userId).map((e) =>
      [new Date(e.createdAt).toISOString(), e.orderId, e.symbol, e.side, e.type, e.status, e.filledQuantity, e.averagePrice, e.notional, e.fee, e.realizedPnl, e.tags.join(' '), e.entryReason, e.exitReason, e.note].map(csvCell).join(','),
    );
    return `﻿${head.join(',')}\n${lines.join('\n')}${lines.length > 0 ? '\n' : ''}`;
  }
}
