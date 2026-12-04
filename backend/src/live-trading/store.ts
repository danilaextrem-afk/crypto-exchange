/**
 * LIVE repository: the only code that reads or writes the live_* tables, and it touches no other table
 * (tests/live-guard.test.ts checks every SQL statement of src/live-trading). Every state change of an
 * order is written together with its row in the append-only live_order_events table.
 */
import { randomUUID } from 'node:crypto';
import type { Clock } from '../common/clock.ts';
import { Decimal } from '../common/decimal.ts';
import type { Database } from '../db/database.ts';
import type { LiveCategory, LiveOrderState, LiveOrderType, LiveSide, LiveTimeInForce, VenueBalance, VenueExecution, VenuePosition } from './types.ts';

export type EventSource = 'api' | 'venue_rest' | 'venue_ws' | 'recovery' | 'reconciliation';

export interface LinkRow {
  readonly id: string;
  readonly user_id: string;
  readonly venue: 'bybit';
  readonly venue_env: 'mainnet' | 'testnet';
  readonly method: 'api_key' | 'broker_oauth';
  readonly key_hint: string;
  readonly sealed_credentials: string | null;
  readonly permissions: string;
  readonly can_trade: number;
  readonly status: 'ACTIVE' | 'UNLINKED';
  readonly created_at: number;
  readonly validated_at: number;
  readonly unlinked_at: number | null;
}

export interface OrderRow {
  readonly id: string;
  readonly user_id: string;
  readonly link_id: string;
  readonly idempotency_key: string;
  readonly request_hash: string;
  readonly order_link_id: string;
  readonly venue_order_id: string | null;
  readonly category: LiveCategory;
  readonly symbol: string;
  readonly side: LiveSide;
  readonly order_type: LiveOrderType;
  readonly qty: string;
  readonly price: string | null;
  readonly time_in_force: LiveTimeInForce;
  readonly notional_estimate: string;
  readonly state: LiveOrderState;
  readonly venue_status: string | null;
  readonly cum_exec_qty: string;
  readonly cum_exec_value: string;
  readonly avg_price: string | null;
  readonly reject_code: string | null;
  readonly reject_reason: string | null;
  readonly created_at: number;
  readonly updated_at: number;
  readonly sent_at: number | null;
  readonly venue_updated_at: number | null;
  /** JSON of OrderConditions (migration 28). */
  readonly conditions: string;
  readonly trigger_price: string | null;
}

export interface NewOrder {
  readonly userId: string;
  readonly linkId: string;
  readonly idempotencyKey: string;
  readonly requestHash: string;
  readonly orderLinkId: string;
  readonly category: LiveCategory;
  readonly symbol: string;
  readonly side: LiveSide;
  readonly orderType: LiveOrderType;
  readonly qty: string;
  readonly price: string | null;
  readonly timeInForce: LiveTimeInForce;
  readonly notional: string;
  readonly conditions?: string;
  readonly triggerPrice?: string | null;
}

export class LiveStore {
  readonly db: Database;
  private readonly clock: Clock;
  private readonly ids: () => string;

  constructor(options: { db: Database; clock: Clock; idFactory?: () => string }) {
    this.db = options.db;
    this.clock = options.clock;
    this.ids = options.idFactory ?? (() => randomUUID());
  }

  newId(prefix: string): string {
    return `${prefix}_${this.ids()}`;
  }

  // ---------------------------------------------------------------- links
  activeLink(userId: string): LinkRow | undefined {
    return this.db.get<LinkRow>("SELECT * FROM live_venue_links WHERE user_id = ? AND venue = 'bybit' AND status = 'ACTIVE'", userId);
  }

  link(userId: string, linkId: string): LinkRow | undefined {
    return this.db.get<LinkRow>('SELECT * FROM live_venue_links WHERE id = ? AND user_id = ?', linkId, userId);
  }

  linkById(linkId: string): LinkRow | undefined {
    return this.db.get<LinkRow>('SELECT * FROM live_venue_links WHERE id = ?', linkId);
  }

  links(userId: string): LinkRow[] {
    return this.db.all<LinkRow>('SELECT * FROM live_venue_links WHERE user_id = ? ORDER BY created_at DESC LIMIT 20', userId);
  }

  activeLinks(): LinkRow[] {
    return this.db.all<LinkRow>("SELECT * FROM live_venue_links WHERE status = 'ACTIVE' ORDER BY created_at LIMIT 10000");
  }

  insertLink(row: Omit<LinkRow, 'status' | 'unlinked_at'>): void {
    this.db.run(
      "INSERT INTO live_venue_links (id, user_id, venue, venue_env, method, key_hint, sealed_credentials, permissions, can_trade, status, created_at, validated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)",
      row.id, row.user_id, row.venue, row.venue_env, row.method, row.key_hint, row.sealed_credentials, row.permissions, row.can_trade, row.created_at, row.validated_at,
    );
  }

  /** Wipes the sealed secret (and the cached venue copies) and marks the link UNLINKED. */
  unlink(userId: string, linkId: string): boolean {
    return this.db.transaction(() => {
      const changed = this.db.run("UPDATE live_venue_links SET sealed_credentials = NULL, status = 'UNLINKED', unlinked_at = ? WHERE id = ? AND user_id = ? AND status = 'ACTIVE'", this.clock.now(), linkId, userId).changes;
      if (changed === 0) return false;
      this.db.run('DELETE FROM live_balance_snapshots WHERE link_id = ?', linkId);
      this.db.run('DELETE FROM live_position_snapshots WHERE link_id = ?', linkId);
      this.db.run('DELETE FROM live_stream_state WHERE link_id = ?', linkId);
      return true;
    });
  }

  // ---------------------------------------------------------------- orders
  orderByIdempotency(userId: string, key: string): OrderRow | undefined {
    return this.db.get<OrderRow>('SELECT * FROM live_orders WHERE user_id = ? AND idempotency_key = ?', userId, key);
  }

  order(userId: string, orderId: string): OrderRow | undefined {
    return this.db.get<OrderRow>('SELECT * FROM live_orders WHERE id = ? AND user_id = ?', orderId, userId);
  }

  orderByLinkId(orderLinkId: string): OrderRow | undefined {
    return this.db.get<OrderRow>('SELECT * FROM live_orders WHERE order_link_id = ?', orderLinkId);
  }

  orders(userId: string, limit: number, beforeCreatedAt: number | null): OrderRow[] {
    return beforeCreatedAt === null
      ? this.db.all<OrderRow>('SELECT * FROM live_orders WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?', userId, limit)
      : this.db.all<OrderRow>('SELECT * FROM live_orders WHERE user_id = ? AND created_at < ? ORDER BY created_at DESC, id DESC LIMIT ?', userId, beforeCreatedAt, limit);
  }

  /**
   * An order of this link + symbol whose venue outcome is not known: UNKNOWN (the answer was lost), or SENT
   * for longer than a request can take (the process stopped mid-request). A SENT order younger than that
   * is an ordinary request in flight and does not block.
   */
  unresolvedOrder(linkId: string, category: string, symbol: string, sentBefore: number): OrderRow | undefined {
    return this.db.get<OrderRow>("SELECT * FROM live_orders WHERE link_id = ? AND category = ? AND symbol = ? AND (state = 'UNKNOWN' OR (state = 'SENT' AND sent_at < ?)) ORDER BY created_at LIMIT 1", linkId, category, symbol, sentBefore);
  }

  pendingOrders(linkId?: string): OrderRow[] {
    return linkId === undefined
      ? this.db.all<OrderRow>("SELECT * FROM live_orders WHERE state IN ('CREATED', 'SENT', 'UNKNOWN', 'ACKED', 'UNTRIGGERED', 'PARTIALLY_FILLED') ORDER BY created_at LIMIT 5000")
      : this.db.all<OrderRow>("SELECT * FROM live_orders WHERE link_id = ? AND state IN ('CREATED', 'SENT', 'UNKNOWN', 'ACKED', 'UNTRIGGERED', 'PARTIALLY_FILLED') ORDER BY created_at LIMIT 5000", linkId);
  }

  /** Daily exposure high-water reservation (only a definitive amend refusal rolls it back). */
  setNotional(orderId: string, notional: string): void {
    this.db.run('UPDATE live_orders SET notional_estimate = ? WHERE id = ?', notional, orderId);
  }

  /** Orders of a link that are not terminal (they block unlinking). */
  openOrdersOfLink(linkId: string): OrderRow[] {
    return this.db.all<OrderRow>("SELECT * FROM live_orders WHERE link_id = ? AND state IN ('CREATED', 'SENT', 'UNKNOWN', 'ACKED', 'UNTRIGGERED', 'PARTIALLY_FILLED') ORDER BY created_at LIMIT 500", linkId);
  }

  hasOpenOrdersForUser(userId: string): boolean {
    return this.db.get("SELECT 1 FROM live_orders WHERE user_id = ? AND state IN ('CREATED', 'SENT', 'UNKNOWN', 'ACKED', 'UNTRIGGERED', 'PARTIALLY_FILLED') LIMIT 1", userId) !== undefined;
  }

  /**
   * Conservative UTC-day exposure. Carry every still-open order into the new day,
   * and retain orders closed today (including ambiguous no-record closes).
   * Late reported trades count even for older terminal orders. Each order is
   * counted once, and a definitive rejection without trades releases its budget.
   */
  dailyNotional(userId: string | null, dayStart: number): Decimal {
    const scope = userId === null ? '' : 'o.user_id = ? AND ';
    const args = userId === null ? [] : [userId];
    const rows = this.db.all<{ id: string; notional_estimate: string; cum_exec_value: string; state: LiveOrderState; reject_code: string | null; exec_value: string | null }>(`
      SELECT o.id, o.notional_estimate, o.cum_exec_value, o.state, o.reject_code, t.exec_value
      FROM live_orders o
      LEFT JOIN live_executions t ON t.order_id = o.id AND t.exec_type = 'Trade'
      WHERE ${scope}(
        ((o.state <> 'REJECTED' OR o.reject_code = 'VENUE_NO_RECORD' OR o.cum_exec_value <> '0')
          AND (o.created_at >= ? OR o.updated_at >= ?
            OR o.state IN ('CREATED', 'SENT', 'UNKNOWN', 'ACKED', 'UNTRIGGERED', 'PARTIALLY_FILLED')))
        OR EXISTS (
          SELECT 1 FROM live_executions e WHERE e.order_id = o.id AND e.exec_type = 'Trade'
            AND (e.exec_time >= ? OR e.recorded_at >= ?)
        )
      )`, ...args, dayStart, dayStart, dayStart, dayStart);
    // Order status is cumulative, while the execution ledger is deduplicated.
    // Take the greater, never add two reports of the same trades. Keep exact
    // decimal arithmetic rather than SQLite's floating-point SUM.
    const totals = new Map<string, { reservation: Decimal; reported: Decimal; trades: Decimal; rejected: boolean }>();
    for (const row of rows) {
      let total = totals.get(row.id);
      if (total === undefined) {
        total = { reservation: Decimal.parse(row.notional_estimate), reported: Decimal.parse(row.cum_exec_value), trades: Decimal.ZERO, rejected: row.state === 'REJECTED' && row.reject_code !== 'VENUE_NO_RECORD' };
        totals.set(row.id, total);
      }
      if (row.exec_value !== null) total.trades = total.trades.add(Decimal.parse(row.exec_value));
    }
    let sum = Decimal.ZERO;
    for (const { reservation, reported, trades, rejected } of totals.values()) {
      const realized = reported.gt(trades) ? reported : trades;
      if (rejected && realized.isZero()) continue;
      sum = sum.add(realized.gt(reservation) ? realized : reservation);
    }
    return sum;
  }

  /** Inserts the order in state CREATED with its first audit event. Throws on a duplicate idempotency key. */
  insertOrder(order: NewOrder): OrderRow {
    const id = this.newId('live_ord');
    const now = this.clock.now();
    this.db.run(
      "INSERT INTO live_orders (id, user_id, link_id, idempotency_key, request_hash, order_link_id, category, symbol, side, order_type, qty, price, time_in_force, notional_estimate, state, created_at, updated_at, conditions, trigger_price) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'CREATED', ?, ?, ?, ?)",
      id, order.userId, order.linkId, order.idempotencyKey, order.requestHash, order.orderLinkId, order.category, order.symbol, order.side, order.orderType, order.qty, order.price, order.timeInForce, order.notional, now, now, order.conditions ?? '{}', order.triggerPrice ?? null,
    );
    this.event(id, order.userId, null, 'CREATED', 'order_accepted', 'api', { symbol: order.symbol, side: order.side, type: order.orderType, qty: order.qty, price: order.price });
    return this.db.get<OrderRow>('SELECT * FROM live_orders WHERE id = ?', id) as OrderRow;
  }

  event(orderId: string, userId: string, from: LiveOrderState | null, to: LiveOrderState, reason: string, source: EventSource, details: Record<string, unknown> = {}): void {
    this.db.run('INSERT INTO live_order_events (order_id, user_id, from_state, to_state, reason, source, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', orderId, userId, from, to, reason.slice(0, 100), source, JSON.stringify(details).slice(0, 4_000), this.clock.now());
  }

  events(orderId: string): Array<{ seq: number; from_state: string | null; to_state: string; reason: string; source: string; created_at: number }> {
    return this.db.all('SELECT seq, from_state, to_state, reason, source, created_at FROM live_order_events WHERE order_id = ? ORDER BY seq', orderId);
  }

  /** Updates the order row and writes the audit event in one transaction. */
  transition(order: OrderRow, to: LiveOrderState, reason: string, source: EventSource, patch: Partial<Pick<OrderRow, 'venue_order_id' | 'venue_status' | 'cum_exec_qty' | 'cum_exec_value' | 'avg_price' | 'reject_code' | 'reject_reason' | 'sent_at' | 'venue_updated_at' | 'notional_estimate' | 'qty' | 'price' | 'trigger_price'>> = {}, details: Record<string, unknown> = {}): OrderRow {
    return this.db.transaction(() => {
      const now = this.clock.now();
      const m = { ...order, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) } as OrderRow;
      // Optimistic check: the row must still be in the state the caller saw.
      const changed = this.db.run(
        'UPDATE live_orders SET state = ?, updated_at = ?, venue_order_id = ?, venue_status = ?, cum_exec_qty = ?, cum_exec_value = ?, avg_price = ?, reject_code = ?, reject_reason = ?, sent_at = ?, venue_updated_at = ?, notional_estimate = ?, qty = ?, price = ?, trigger_price = ? WHERE id = ? AND state = ?',
        to, now, m.venue_order_id, m.venue_status, m.cum_exec_qty, m.cum_exec_value, m.avg_price, m.reject_code, m.reject_reason, m.sent_at, m.venue_updated_at, m.notional_estimate, m.qty, m.price, m.trigger_price, order.id, order.state,
      ).changes;
      if (changed === 0) throw new Error('live order changed concurrently');
      this.event(order.id, order.user_id, order.state, to, reason, source, details);
      return this.db.get<OrderRow>('SELECT * FROM live_orders WHERE id = ?', order.id) as OrderRow;
    });
  }

  // ---------------------------------------------------------------- executions
  /** Inserts a fill once per venue execution id. Returns true when it was new. */
  insertExecution(userId: string, orderId: string, e: VenueExecution, source: 'venue_rest' | 'venue_ws'): boolean {
    return (
      this.db.run(
        "INSERT OR IGNORE INTO live_executions (venue, exec_id, user_id, order_id, order_link_id, venue_order_id, category, symbol, side, exec_price, exec_qty, exec_value, exec_fee, fee_currency, exec_type, exec_time, is_maker, source, recorded_at) VALUES ('bybit', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        e.execId, userId, orderId, e.orderLinkId, e.venueOrderId, e.category, e.symbol, e.side, e.execPrice, e.execQty, e.execValue, e.execFee, e.feeCurrency, e.execType, e.execTime, e.isMaker ? 1 : 0, source, this.clock.now(),
      ).changes === 1
    );
  }

  executions(userId: string, orderId: string | null, limit: number): Array<Record<string, string | number | null>> {
    return orderId === null
      ? this.db.all('SELECT exec_id, order_id, symbol, side, exec_price, exec_qty, exec_value, exec_fee, fee_currency, exec_type, exec_time, is_maker FROM live_executions WHERE user_id = ? ORDER BY exec_time DESC LIMIT ?', userId, limit)
      : this.db.all('SELECT exec_id, order_id, symbol, side, exec_price, exec_qty, exec_value, exec_fee, fee_currency, exec_type, exec_time, is_maker FROM live_executions WHERE user_id = ? AND order_id = ? ORDER BY exec_time', userId, orderId);
  }

  /** Fees of an order per currency, summed from the venue's executions (deduplicated by exec id). */
  fees(orderId: string): Array<{ currency: string; amount: string }> {
    const sums = new Map<string, Decimal>();
    for (const row of this.db.all<{ exec_fee: string; fee_currency: string | null }>('SELECT exec_fee, fee_currency FROM live_executions WHERE order_id = ?', orderId)) {
      const currency = row.fee_currency ?? 'UNKNOWN';
      sums.set(currency, (sums.get(currency) ?? Decimal.ZERO).add(Decimal.parse(row.exec_fee)));
    }
    return [...sums].map(([currency, amount]) => ({ currency, amount: amount.toString() }));
  }

  tradeTotals(orderId: string): { qty: Decimal; value: Decimal } {
    return this.db.all<{ exec_qty: string; exec_value: string }>("SELECT exec_qty, exec_value FROM live_executions WHERE order_id = ? AND exec_type = 'Trade'", orderId)
      .reduce((s, r) => ({ qty: s.qty.add(Decimal.parse(r.exec_qty)), value: s.value.add(Decimal.parse(r.exec_value)) }), { qty: Decimal.ZERO, value: Decimal.ZERO });
  }

  filledQty(orderId: string): Decimal {
    return this.tradeTotals(orderId).qty;
  }

  // ---------------------------------------------------------------- venue-reported copies
  replaceBalances(linkId: string, userId: string, balances: readonly VenueBalance[], reportedAt: number): void {
    this.db.transaction(() => {
      this.db.run('DELETE FROM live_balance_snapshots WHERE link_id = ?', linkId);
      for (const b of balances) {
        this.db.run('INSERT INTO live_balance_snapshots (link_id, user_id, coin, wallet_balance, locked, equity, usd_value, venue_reported_at, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', linkId, userId, b.coin, b.walletBalance, b.locked, b.equity, b.usdValue, reportedAt, this.clock.now());
      }
    });
  }

  /** Stream updates may carry only some coins: upsert, never drop the others. */
  upsertBalances(linkId: string, userId: string, balances: readonly VenueBalance[], reportedAt: number): void {
    this.db.transaction(() => {
      for (const b of balances) {
        this.db.run(
          'INSERT INTO live_balance_snapshots (link_id, user_id, coin, wallet_balance, locked, equity, usd_value, venue_reported_at, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(link_id, coin) DO UPDATE SET wallet_balance = excluded.wallet_balance, locked = excluded.locked, equity = excluded.equity, usd_value = excluded.usd_value, venue_reported_at = excluded.venue_reported_at, fetched_at = excluded.fetched_at WHERE excluded.venue_reported_at >= live_balance_snapshots.venue_reported_at',
          linkId, userId, b.coin, b.walletBalance, b.locked, b.equity, b.usdValue, reportedAt, this.clock.now(),
        );
      }
    });
  }

  upsertPositions(linkId: string, userId: string, positions: readonly VenuePosition[]): void {
    this.db.transaction(() => {
      for (const p of positions) {
        this.db.run(
          'INSERT INTO live_position_snapshots (link_id, user_id, category, symbol, position_idx, side, size, avg_price, mark_price, unrealised_pnl, venue_updated_at, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(link_id, category, symbol, position_idx) DO UPDATE SET side = excluded.side, size = excluded.size, avg_price = excluded.avg_price, mark_price = excluded.mark_price, unrealised_pnl = excluded.unrealised_pnl, venue_updated_at = excluded.venue_updated_at, fetched_at = excluded.fetched_at WHERE excluded.venue_updated_at >= live_position_snapshots.venue_updated_at',
          linkId, userId, p.category, p.symbol, p.positionIdx, p.side, p.size, p.avgPrice, p.markPrice, p.unrealisedPnl, p.updatedTime, this.clock.now(),
        );
      }
    });
  }

  balances(linkId: string): Array<{ coin: string; wallet_balance: string; locked: string; equity: string; usd_value: string | null; venue_reported_at: number; fetched_at: number }> {
    return this.db.all('SELECT coin, wallet_balance, locked, equity, usd_value, venue_reported_at, fetched_at FROM live_balance_snapshots WHERE link_id = ? ORDER BY coin', linkId);
  }

  replacePositions(linkId: string, userId: string, category: LiveCategory, positions: readonly VenuePosition[]): void {
    this.db.transaction(() => {
      this.db.run('DELETE FROM live_position_snapshots WHERE link_id = ? AND category = ?', linkId, category);
      for (const p of positions) {
        this.db.run('INSERT OR REPLACE INTO live_position_snapshots (link_id, user_id, category, symbol, position_idx, side, size, avg_price, mark_price, unrealised_pnl, venue_updated_at, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', linkId, userId, p.category, p.symbol, p.positionIdx, p.side, p.size, p.avgPrice, p.markPrice, p.unrealisedPnl, p.updatedTime, this.clock.now());
      }
    });
  }

  positions(linkId: string): Array<Record<string, string | number>> {
    return this.db.all('SELECT category, symbol, position_idx, side, size, avg_price, mark_price, unrealised_pnl, venue_updated_at, fetched_at FROM live_position_snapshots WHERE link_id = ? ORDER BY category, symbol', linkId);
  }

  streamState(linkId: string): { last_exec_time: number | null; last_resync_at: number | null; resyncs: number } | undefined {
    return this.db.get('SELECT last_exec_time, last_resync_at, resyncs FROM live_stream_state WHERE link_id = ?', linkId);
  }

  noteExecTime(linkId: string, execTime: number): void {
    this.db.run('INSERT INTO live_stream_state (link_id, last_exec_time) VALUES (?, ?) ON CONFLICT(link_id) DO UPDATE SET last_exec_time = MAX(COALESCE(last_exec_time, 0), excluded.last_exec_time)', linkId, execTime);
  }

  noteResync(linkId: string): void {
    this.db.run('INSERT INTO live_stream_state (link_id, last_resync_at, resyncs) VALUES (?, ?, 1) ON CONFLICT(link_id) DO UPDATE SET last_resync_at = excluded.last_resync_at, resyncs = resyncs + 1', linkId, this.clock.now());
  }

  // ---------------------------------------------------------------- reconciliation issues
  /** Flags a difference for a human. The same open issue is not flagged twice. Returns true when new. */
  flag(kind: string, userId: string | null, orderId: string | null, local: string | null, venue: string | null, details: Record<string, unknown> = {}): boolean {
    const open = this.db.get('SELECT id FROM live_reconciliation_issues WHERE kind = ? AND COALESCE(order_id, \'\') = COALESCE(?, \'\') AND COALESCE(user_id, \'\') = COALESCE(?, \'\') AND resolved_at IS NULL', kind, orderId, userId);
    if (open !== undefined) return false;
    this.db.run('INSERT INTO live_reconciliation_issues (id, user_id, order_id, kind, local_value, venue_value, details, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', this.newId('live_iss'), userId, orderId, kind, local, venue, JSON.stringify(details).slice(0, 4_000), this.clock.now());
    return true;
  }

  openIssues(limit = 200): Array<Record<string, string | number | null>> {
    return this.db.all('SELECT id, user_id, order_id, kind, local_value, venue_value, details, detected_at FROM live_reconciliation_issues WHERE resolved_at IS NULL ORDER BY detected_at DESC LIMIT ?', limit);
  }

  // ---------------------------------------------------------------- OAuth state
  saveOAuthState(userId: string, stateHash: string, expiresAt: number): void {
    this.db.run('DELETE FROM live_oauth_states WHERE expires_at < ?', this.clock.now());
    this.db.run('INSERT INTO live_oauth_states (state_hash, user_id, expires_at) VALUES (?, ?, ?)', stateHash, userId, expiresAt);
  }

  /** Single use: the row is deleted whether or not it matches. */
  takeOAuthState(userId: string, stateHash: string): boolean {
    const row = this.db.get<{ user_id: string; expires_at: number }>('SELECT user_id, expires_at FROM live_oauth_states WHERE state_hash = ?', stateHash);
    this.db.run('DELETE FROM live_oauth_states WHERE state_hash = ?', stateHash);
    return row !== undefined && row.user_id === userId && row.expires_at > this.clock.now();
  }
}
