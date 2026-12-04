/**
 * LIVE order pipeline, venue event application, resync, reconciliation and crash recovery.
 *
 * place():  validate (instrument rules) → risk limits (per order, per user per day, global per day,
 *           allowed symbols, spot only unless derivatives are enabled twice) → idempotency (one client
 *           key = exactly one venue order) → persist CREATED with a server-generated orderLinkId →
 *           SENT → send ONCE → ACKED | REJECTED (definitive refusal) | UNKNOWN (timeout / unreadable) →
 *           UNKNOWN is resolved by querying the venue with the orderLinkId, never by sending again.
 * Every transition is written with its row in the append-only live_order_events table.
 * Fills are recorded once per venue execution id; fees come from the venue's executions.
 * Reconciliation compares local state with the venue and FLAGS differences; it changes a local order
 * only through an allowed transition reported by the venue itself.
 */
import { randomBytes } from 'node:crypto';
import type { Clock } from '../common/clock.ts';
import { Decimal } from '../common/decimal.ts';
import { AppError, ErrorCodes } from '../common/errors.ts';
import type { Logger } from '../common/logger.ts';
import { requestHash, toAppError } from './access.ts';
import type { LinkService } from './access.ts';
import { isVenueError } from './errors.ts';
import type { ExecutionVenue } from './execution-venue.ts';
import { LiveClosedError } from './gated-venue.ts';
import type { EventSource, LinkRow, LiveStore, OrderRow } from './store.ts';
import { canTransition, spotOrderFilter, TERMINAL_STATES } from './types.ts';
import type { OrderConditions, OrderRef, InstrumentRules, LiveCategory, LiveOrderState, LiveOrderType, LiveSide, LiveTimeInForce, VenueCredentials, VenueExecution, VenueOrder } from './types.ts';

export interface PlaceInput {
  readonly idempotencyKey: string;
  readonly category: LiveCategory;
  readonly symbol: string;
  readonly side: LiveSide;
  readonly type: LiveOrderType;
  readonly qty: string;
  readonly price: string | null;
  readonly timeInForce: LiveTimeInForce;
  /** Trigger (conditional order) and/or attached TP/SL. */
  readonly conditions?: OrderConditions;
}

export interface RiskSettings {
  readonly allowedSymbols: readonly string[];
  /** True only when LIVE_DERIVATIVES_ENABLED=true AND the admin flag live_derivatives is on. */
  readonly derivativesAllowed: () => boolean;
  readonly maxOrderNotional: Decimal;
  readonly maxDailyNotionalPerUser: Decimal;
  readonly maxDailyNotionalGlobal: Decimal;
  readonly marketPriceBufferPercent: Decimal;
}

export interface LiveOrderView {
  readonly mode: 'LIVE';
  readonly source: 'venue-reported';
  readonly orderId: string;
  readonly idempotencyKey: string;
  readonly venue: 'bybit';
  readonly orderLinkId: string;
  readonly venueOrderId: string | null;
  readonly category: LiveCategory;
  readonly symbol: string;
  readonly side: LiveSide;
  readonly type: LiveOrderType;
  readonly qty: string;
  readonly price: string | null;
  readonly timeInForce: LiveTimeInForce;
  readonly state: LiveOrderState;
  readonly venueStatus: string | null;
  readonly filledQty: string;
  readonly filledValue: string;
  readonly avgPrice: string | null;
  readonly fees: ReadonlyArray<{ currency: string; amount: string }>;
  readonly rejectCode: string | null;
  readonly rejectReason: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly venueUpdatedAt: number | null;
  readonly conditions: OrderConditions;
  readonly triggerPrice: string | null;
}

const DAY = 86_400_000;
const SEVEN_DAYS = 7 * DAY;

export interface LiveOrderServiceOptions {
  readonly store: LiveStore;
  readonly links: LinkService;
  readonly venue: ExecutionVenue;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly risk: RiskSettings;
  /**
   * FRESH reference price of the symbol (e.g. best ask of the live public book) with the time it was
   * observed; null = none. Prices older than `referenceMaxAgeMs` are refused (never estimated from a cache).
   */
  readonly priceReference: (symbol: string) => { readonly price: string; readonly observedAt: number } | null;
  readonly referenceMaxAgeMs?: number;
  readonly unknownGraceMs: number;
  readonly onIssue?: (kind: string, userId: string | null) => void;
}

function riskError(limit: string, message: string, details: Record<string, unknown> = {}): AppError {
  return new AppError(ErrorCodes.RISK_LIMIT, message, 422, { limit, ...details });
}

export function conditionsOf(row: Pick<OrderRow, 'conditions'>): OrderConditions {
  try {
    return JSON.parse(row.conditions ?? '{}') as OrderConditions;
  } catch {
    return {};
  }
}

/** The venue reference of an order (spot: with the orderFilter it was placed with). */
export function refOf(row: OrderRow): OrderRef {
  return { category: row.category, symbol: row.symbol, orderLinkId: row.order_link_id, ...(row.category === 'spot' ? { orderFilter: spotOrderFilter(conditionsOf(row)) } : {}) };
}

/** Longer than any order request can take (transport timeout and bounded clock resync included). */
const IN_FLIGHT_MS = 30_000;

export class LiveOrderService {
  private readonly o: LiveOrderServiceOptions;

  constructor(options: LiveOrderServiceOptions) {
    this.o = options;
  }

  private get store(): LiveStore {
    return this.o.store;
  }

  view(row: OrderRow): LiveOrderView {
    return {
      mode: 'LIVE',
      source: 'venue-reported',
      orderId: row.id,
      idempotencyKey: row.idempotency_key,
      venue: 'bybit',
      orderLinkId: row.order_link_id,
      venueOrderId: row.venue_order_id,
      category: row.category,
      symbol: row.symbol,
      side: row.side,
      type: row.order_type,
      qty: row.qty,
      price: row.price,
      timeInForce: row.time_in_force,
      state: row.state,
      venueStatus: row.venue_status,
      filledQty: row.cum_exec_qty,
      filledValue: row.cum_exec_value,
      avgPrice: row.avg_price,
      fees: this.store.fees(row.id),
      rejectCode: row.reject_code,
      rejectReason: row.reject_reason,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      venueUpdatedAt: row.venue_updated_at,
      conditions: conditionsOf(row),
      triggerPrice: row.trigger_price,
    };
  }

  /** Credentials of the link the ORDER was placed with (never of a newer link). */
  private credsForOrder(row: OrderRow): VenueCredentials {
    const link = this.store.linkById(row.link_id);
    const opened = link === undefined || link.user_id !== row.user_id || link.status !== 'ACTIVE' ? null : this.o.links.open(link);
    if (opened === null) throw new AppError(ErrorCodes.LIVE_TRADING_CLOSED, 'The venue link of this order is not active', 403, { reasons: [{ code: 'ACCOUNT_NOT_LINKED' }] });
    return opened.creds;
  }

  private creds(userId: string): { link: LinkRow; creds: VenueCredentials } {
    const opened = this.o.links.credentials(userId);
    if (opened === null) throw new AppError(ErrorCodes.LIVE_TRADING_CLOSED, 'No linked venue account', 403, { reasons: [{ code: 'ACCOUNT_NOT_LINKED' }] });
    return opened;
  }

  // ------------------------------------------------------------------ validation and risk
  private checkStatic(input: Pick<PlaceInput, 'category' | 'symbol'>): void {
    if (input.category !== 'spot' && !this.o.risk.derivativesAllowed()) throw riskError('CATEGORY', 'Only spot is enabled for LIVE trading', { category: input.category });
    if (!this.o.risk.allowedSymbols.includes(input.symbol)) throw riskError('SYMBOL', 'This symbol is not enabled for LIVE trading', { symbol: input.symbol });
  }

  private validateAgainstRules(rules: InstrumentRules, qty: Decimal, price: Decimal | null, type: LiveOrderType = price === null ? 'MARKET' : 'LIMIT'): void {
    const step = Decimal.parse(rules.qtyStep);
    if (type === 'MARKET' && rules.maxMarketQty !== null && qty.gt(Decimal.parse(rules.maxMarketQty))) throw new AppError(ErrorCodes.INVALID_QUANTITY, `qty is above the MARKET maximum ${rules.maxMarketQty}`, 400, { maxMarketQty: rules.maxMarketQty });
    if (!qty.isPositive() || !qty.isMultipleOf(step)) throw new AppError(ErrorCodes.INVALID_QUANTITY, `qty must be a positive multiple of ${rules.qtyStep}`, 400, { qtyStep: rules.qtyStep });
    if (qty.lt(Decimal.parse(rules.minQty))) throw new AppError(ErrorCodes.INVALID_QUANTITY, `qty is below the minimum ${rules.minQty}`, 400, { minQty: rules.minQty });
    if (type === 'LIMIT' && rules.maxQty !== null && qty.gt(Decimal.parse(rules.maxQty))) throw new AppError(ErrorCodes.INVALID_QUANTITY, `qty is above the maximum ${rules.maxQty}`, 400, { maxQty: rules.maxQty });
    if (price !== null) {
      if (!price.isPositive() || !price.isMultipleOf(Decimal.parse(rules.tickSize))) throw new AppError(ErrorCodes.INVALID_PRICE, `price must be a positive multiple of ${rules.tickSize}`, 400, { tickSize: rules.tickSize });
      const notional = qty.mul(price);
      if (rules.minNotional !== null && notional.lt(Decimal.parse(rules.minNotional))) throw new AppError(ErrorCodes.INVALID_QUANTITY, `order value is below the venue minimum ${rules.minNotional}`, 400);
      if (rules.maxNotional !== null && notional.gt(Decimal.parse(rules.maxNotional))) throw new AppError(ErrorCodes.INVALID_QUANTITY, `order value is above the venue maximum ${rules.maxNotional}`, 400);
    }
  }

  /** A fresh reference price, or a refusal. */
  private reference(symbol: string): Decimal {
    const ref = this.o.priceReference(symbol);
    const price = ref === null ? null : Decimal.tryParse(ref.price);
    const age = ref === null ? Number.NaN : this.o.clock.now() - ref.observedAt;
    // A future or non-finite observation is not evidence of a fresh market price.
    // The observation clock is local; reject invalid timestamps rather than opening the risk gate.
    if (ref === null || price === null || !price.isPositive() || !Number.isSafeInteger(ref.observedAt) || !Number.isFinite(age) || age < 0 || age > (this.o.referenceMaxAgeMs ?? 5_000)) {
      throw riskError('PRICE_REFERENCE', 'No fresh reference price for this symbol right now; the order was not sent');
    }
    return price;
  }

  /**
   * Notional used by every limit: qty x max(limit price, fresh reference) for LIMIT orders of either side
   * (a SELL far below the market still moves qty x market value), qty x reference x (1 + buffer) for MARKET.
   */
  notionalOf(symbol: string, type: LiveOrderType, qty: Decimal, price: Decimal | null, triggerPrice: Decimal | null = null): Decimal {
    let basis = this.reference(symbol);
    // A conditional order is accounted at the HIGHEST of trigger, limit and current market price.
    if (triggerPrice !== null && triggerPrice.gt(basis)) basis = triggerPrice;
    if (type === 'LIMIT' && price !== null) return qty.mul(price.gt(basis) ? price : basis);
    return qty.mul(basis).add(qty.mul(basis).percentOf(this.o.risk.marketPriceBufferPercent));
  }

  /** Checks trigger and TP/SL against the instrument, the side and the fresh market price. */
  private validateConditions(input: PlaceInput, rules: InstrumentRules, price: Decimal | null): void {
    const c = input.conditions ?? {};
    const tick = Decimal.parse(rules.tickSize);
    const bad = (message: string): AppError => new AppError(ErrorCodes.INVALID_PRICE, message, 400);
    const onTick = (value: string, field: string): Decimal => {
      const d = Decimal.tryParse(value);
      if (d === null || !d.isPositive() || !d.isMultipleOf(tick)) throw bad(`${field} must be a positive multiple of ${rules.tickSize}`);
      return d;
    };
    let entry = price;
    if (c.trigger !== undefined) {
      if (c.trigger.kind === 'TPSL_ORDER' && input.category !== 'spot') throw bad('trigger.kind TPSL_ORDER exists for spot only');
      const trigger = onTick(c.trigger.price, 'trigger.price');
      const ref = this.reference(input.symbol);
      if (c.trigger.direction === 'RISE' && !trigger.gt(ref)) throw bad('trigger.direction RISE needs a trigger price above the current market price');
      if (c.trigger.direction === 'FALL' && !trigger.lt(ref)) throw bad('trigger.direction FALL needs a trigger price below the current market price');
      entry = entry ?? trigger;
    }
    if (c.takeProfit === undefined && c.stopLoss === undefined) return;
    // Docs: spot TP/SL can be attached to LIMIT orders (not to conditional ones).
    if (input.category === 'spot' && (input.type !== 'LIMIT' || c.trigger !== undefined)) throw bad('spot take-profit / stop-loss can be attached to a plain LIMIT order only');
    const basis = entry ?? this.reference(input.symbol);
    const tp = c.takeProfit === undefined ? null : onTick(c.takeProfit.price, 'takeProfit.price');
    const sl = c.stopLoss === undefined ? null : onTick(c.stopLoss.price, 'stopLoss.price');
    if (c.takeProfit?.limitPrice != null) onTick(c.takeProfit.limitPrice, 'takeProfit.limitPrice');
    if (c.stopLoss?.limitPrice != null) onTick(c.stopLoss.limitPrice, 'stopLoss.limitPrice');
    const buy = input.side === 'BUY';
    if (tp !== null && (buy ? !tp.gt(basis) : !tp.lt(basis))) throw bad(`takeProfit.price must be ${buy ? 'above' : 'below'} the entry price`);
    if (sl !== null && (buy ? !sl.lt(basis) : !sl.gt(basis))) throw bad(`stopLoss.price must be ${buy ? 'below' : 'above'} the entry price`);
  }

  private checkLimits(userId: string, notional: Decimal): void {
    const risk = this.o.risk;
    if (notional.gt(risk.maxOrderNotional)) throw riskError('ORDER_NOTIONAL', `Order value exceeds the LIVE limit per order (${risk.maxOrderNotional.toString()})`);
    const now = this.o.clock.now();
    const dayStart = now - (now % DAY);
    if (this.store.dailyNotional(userId, dayStart).add(notional).gt(risk.maxDailyNotionalPerUser)) throw riskError('DAILY_USER_NOTIONAL', 'Daily LIVE limit of this account reached');
    if (this.store.dailyNotional(null, dayStart).add(notional).gt(risk.maxDailyNotionalGlobal)) throw riskError('DAILY_GLOBAL_NOTIONAL', 'Daily LIVE limit of the platform reached');
  }

  // ------------------------------------------------------------------ commands
  async place(userId: string, input: PlaceInput, authorize?: (category: LiveCategory) => void): Promise<{ order: LiveOrderView; replayed: boolean }> {
    const { link, creds } = this.creds(userId);
    if (link.can_trade !== 1) throw new AppError(ErrorCodes.FORBIDDEN, 'The linked key is read-only (no SpotTrade permission)', 403);
    const hash = requestHash({ c: input.category, s: input.symbol, side: input.side, t: input.type, q: input.qty, p: input.price, tif: input.timeInForce, x: input.conditions ?? {} });
    const replay = this.replay(userId, input.idempotencyKey, hash);
    if (replay !== null) return replay;
    this.checkStatic(input);
    const qty = Decimal.parse(input.qty);
    const price = input.price === null ? null : Decimal.parse(input.price);
    if (input.type === 'LIMIT' && price === null) throw new AppError(ErrorCodes.INVALID_PRICE, 'price is required for a LIMIT order', 400);
    if (input.type === 'MARKET' && price !== null) throw new AppError(ErrorCodes.INVALID_PRICE, 'price must be omitted for a MARKET order', 400);
    let rules: InstrumentRules;
    try {
      rules = await this.o.venue.getInstrument(input.category, input.symbol);
    } catch (error) {
      if (error instanceof LiveClosedError) throw error;
      throw toAppError(error);
    }
    // The instrument lookup yielded: a concurrent identical request may already have reserved the full daily limit.
    // Replay before price/risk checks, otherwise an identical retry can incorrectly fail instead of returning its order.
    const concurrentReplay = this.replay(userId, input.idempotencyKey, hash);
    if (concurrentReplay !== null) {
      authorize?.(input.category);
      return concurrentReplay;
    }
    this.validateAgainstRules(rules, qty, price, input.type);
    this.validateConditions(input, rules, price);
    const triggerPrice = input.conditions?.trigger === undefined ? null : Decimal.parse(input.conditions.trigger.price);
    const notional = this.notionalOf(input.symbol, input.type, qty, price, triggerPrice);
    // A rate-limit window of this key is "not sent, retry later" — never a recorded refusal.
    const wait = this.o.venue.sendWait(creds, 'create');
    if (wait > 0) throw new AppError(ErrorCodes.RATE_LIMITED, 'Venue rate limit window for this account; not sent, retry later', 429, { retryAfterMs: Math.max(1_000, wait) });
    const orderLinkId = `vx-${randomBytes(16).toString('hex')}`;
    let row: OrderRow;
    try {
      // Synchronous transaction: limits are checked and the order is persisted atomically (no interleaving).
      row = this.store.db.transaction(() => {
        // Recheck the HTTP caller's current session and category-specific compliance
        // inside the final synchronous transaction, after the instrument await.
        authorize?.(input.category);
        this.checkStatic(input);
        // The instrument lookup yields. A concurrent unlink or deletion must invalidate captured credentials.
        if (this.store.activeLink(userId)?.id !== link.id) {
          throw new AppError(ErrorCodes.LIVE_TRADING_CLOSED, 'The venue link changed before the order was sent', 403, { reasons: [{ code: 'ACCOUNT_NOT_LINKED' }] });
        }
        // An earlier order of this account on this symbol was sent and its outcome is not known yet: a new
        // order (with a new idempotencyKey) could execute twice if the first one did reach the venue.
        // (A concurrent request with the SAME key is not blocked here: its insert below hits the unique key
        // and it is answered with the first request's result.)
        const pending = this.store.orderByIdempotency(userId, input.idempotencyKey) === undefined ? this.store.unresolvedOrder(link.id, input.category, input.symbol, this.o.clock.now() - IN_FLIGHT_MS) : undefined;
        if (pending !== undefined) throw new AppError(ErrorCodes.ORDER_OUTCOME_PENDING, 'An earlier order on this symbol has an unknown outcome and is being checked with the venue; nothing was sent, retry after it is resolved', 409, { orderId: pending.id });
        this.checkLimits(userId, notional);
        const created = this.store.insertOrder({ userId, linkId: link.id, idempotencyKey: input.idempotencyKey, requestHash: hash, orderLinkId, category: input.category, symbol: input.symbol, side: input.side, orderType: input.type, qty: input.qty, price: input.price, timeInForce: input.type === 'MARKET' ? 'IOC' : input.timeInForce, notional: notional.toString(), conditions: JSON.stringify(input.conditions ?? {}), triggerPrice: triggerPrice?.toString() ?? null });
        // Marked SENT before the request leaves: a crash from here on is resolved by querying orderLinkId.
        return this.store.transition(created, 'SENT', 'sending', 'api', { sent_at: this.o.clock.now() });
      });
    } catch (error) {
      if (error instanceof AppError) throw error;
      // UNIQUE(user_id, idempotency_key): a concurrent request with the same key won the race.
      const again = this.replay(userId, input.idempotencyKey, hash);
      if (again !== null) return again;
      throw error;
    }
    row = await this.send(row, creds);
    return { order: this.view(row), replayed: false };
  }

  private replay(userId: string, key: string, hash: string): { order: LiveOrderView; replayed: boolean } | null {
    const existing = this.store.orderByIdempotency(userId, key);
    if (existing === undefined) return null;
    if (existing.request_hash !== hash) throw new AppError(ErrorCodes.IDEMPOTENCY_CONFLICT, 'This idempotencyKey was already used for a different order', 409);
    return { order: this.view(existing), replayed: true };
  }

  private async send(row: OrderRow, creds: VenueCredentials): Promise<OrderRow> {
    // The private stream may report the order before the REST answer arrives: always continue from the
    // freshest row, and never move an order backwards.
    const fresh = (): OrderRow => this.store.order(row.user_id, row.id) ?? row;
    try {
      const conditions = conditionsOf(row);
      const ack = await this.o.venue.placeOrder(creds, { category: row.category, symbol: row.symbol, side: row.side, orderType: row.order_type, qty: row.qty, price: row.price, timeInForce: row.time_in_force, orderLinkId: row.order_link_id, conditions });
      const current = fresh();
      // A conditional order is acknowledged as waiting for its trigger.
      if (current.state === 'SENT') return this.store.transition(current, conditions.trigger !== undefined ? 'UNTRIGGERED' : 'ACKED', 'venue_ack', 'venue_rest', { venue_order_id: ack.venueOrderId });
      this.store.event(current.id, current.user_id, current.state, current.state, 'venue_ack_after_stream', 'venue_rest', { venueOrderId: ack.venueOrderId });
      return current;
    } catch (error) {
      const current = fresh();
      if (current.state !== 'SENT') return current;
      if (error instanceof LiveClosedError) return this.store.transition(current, 'REJECTED', 'live_closed_before_send', 'api', { reject_code: 'LIVE_TRADING_CLOSED', reject_reason: 'Activation gates closed; not sent' });
      if (isVenueError(error) && error.kind === 'LOCAL_RATE_LIMITED') {
        return this.store.transition(current, 'REJECTED', 'not_sent_local_rate_limit', 'api', { reject_code: 'NOT_SENT_RATE_LIMITED', reject_reason: 'Not sent (rate-limit window of this account); retry with a new idempotencyKey' });
      }
      if (isVenueError(error) && error.definitive) {
        return this.store.transition(current, 'REJECTED', 'venue_refused', 'venue_rest', { reject_code: `VENUE_${error.kind}`, reject_reason: error.message.slice(0, 300) }, { retCode: error.retCode, httpStatus: error.httpStatus });
      }
      // Timeout, network, 5xx, unreadable answer, duplicate orderLinkId: the outcome is unknown.
      const kind = isVenueError(error) ? error.kind : 'UNEXPECTED';
      this.o.logger.warn('LIVE order outcome unknown; resolving by orderLinkId', { orderId: row.id, kind });
      const unknown = this.store.transition(current, 'UNKNOWN', 'outcome_unknown', 'venue_rest', {}, { kind });
      return this.resolve(unknown, creds, 'venue_rest');
    }
  }

  /** Resolves an order whose venue state is not known locally by querying its orderLinkId. Never re-sends. */
  async resolve(row: OrderRow, creds: VenueCredentials, source: EventSource): Promise<OrderRow> {
    let found: VenueOrder | null;
    try {
      found = await this.o.venue.getOrderStatus(creds, refOf(row));
    } catch (error) {
      if (!(error instanceof LiveClosedError)) this.o.logger.warn('LIVE order status query failed; will retry later', { orderId: row.id, kind: isVenueError(error) ? error.kind : 'UNEXPECTED' });
      return this.store.order(row.user_id, row.id) ?? row;
    }
    if (found !== null) {
      this.applyVenueOrder(found, source, row.link_id);
      return this.store.order(row.user_id, row.id) ?? row;
    }
    const current = this.store.order(row.user_id, row.id) ?? row;
    const since = current.sent_at ?? current.created_at;
    if ((current.state === 'UNKNOWN' || current.state === 'SENT') && this.o.clock.now() - since > this.o.unknownGraceMs) {
      const from = current.state === 'SENT' ? this.store.transition(current, 'UNKNOWN', 'outcome_unknown', source) : current;
      const closed = this.store.transition(from, 'REJECTED', 'venue_has_no_record', source, { reject_code: 'VENUE_NO_RECORD', reject_reason: 'The venue has no order with this orderLinkId after the grace period' });
      // Not silent: if the order turns up later, the conflict is flagged again by applyVenueOrder.
      this.flag('UNKNOWN_CLOSED_NO_RECORD', closed.user_id, closed.id, 'UNKNOWN', 'none');
      return closed;
    }
    return current;
  }

  private readonly amendInFlight = new Set<string>();

  async amend(userId: string, orderId: string, change: { qty: string | null; price: string | null; triggerPrice?: string | null }, authorize?: (category: LiveCategory) => void): Promise<LiveOrderView> {
    const key = JSON.stringify([userId, orderId]);
    if (this.amendInFlight.has(key)) throw new AppError(ErrorCodes.ORDER_OUTCOME_PENDING, 'An amendment is already in progress', 409);
    this.amendInFlight.add(key);
    try {
      return await this.amendOnce(userId, orderId, change, authorize);
    } finally {
      this.amendInFlight.delete(key);
    }
  }

  private async amendOnce(userId: string, orderId: string, change: { qty: string | null; price: string | null; triggerPrice?: string | null }, authorize?: (category: LiveCategory) => void): Promise<LiveOrderView> {
    const row = this.store.order(userId, orderId);
    if (row === undefined) throw new AppError(ErrorCodes.NOT_FOUND, 'Not found', 404);
    if (row.state !== 'ACKED' && row.state !== 'PARTIALLY_FILLED' && row.state !== 'UNTRIGGERED') throw new AppError(ErrorCodes.ORDER_NOT_OPEN, 'Only open orders can be amended', 409);
    const newTrigger = change.triggerPrice ?? null;
    // A trigger can be moved only while the order still waits for it; a MARKET order can be amended only then.
    if (newTrigger !== null && row.state !== 'UNTRIGGERED') throw new AppError(ErrorCodes.INVALID_REQUEST, 'triggerPrice can be changed only before the trigger', 409);
    if (row.order_type !== 'LIMIT' && (row.state !== 'UNTRIGGERED' || change.price !== null)) throw new AppError(ErrorCodes.INVALID_REQUEST, 'Only LIMIT orders (or the qty / trigger of an untriggered order) can be amended', 400);
    this.checkStatic(row);
    const creds = this.credsForOrder(row);
    const rules = await this.o.venue.getInstrument(row.category, row.symbol).catch((error: unknown) => {
      throw error instanceof LiveClosedError ? error : toAppError(error);
    });
    const latest = this.store.order(userId, orderId);
    if (latest === undefined || latest.state !== row.state || latest.updated_at !== row.updated_at || latest.notional_estimate !== row.notional_estimate || latest.qty !== row.qty || latest.price !== row.price || latest.trigger_price !== row.trigger_price || latest.cum_exec_qty !== row.cum_exec_qty || this.store.activeLink(userId)?.id !== row.link_id) {
      throw new AppError(ErrorCodes.ORDER_OUTCOME_PENDING, 'Order or account changed during validation; retry with fresh state', 409);
    }
    const qty = Decimal.parse(change.qty ?? row.qty);
    const price = row.order_type === 'LIMIT' ? Decimal.parse(change.price ?? row.price ?? '0') : null;
    this.validateAgainstRules(rules, qty, price, row.order_type);
    const trigger = newTrigger !== null ? Decimal.tryParse(newTrigger) : row.trigger_price === null ? null : Decimal.parse(row.trigger_price);
    if (newTrigger !== null) {
      const dir = conditionsOf(row).trigger?.direction;
      const ref = this.reference(row.symbol);
      if (trigger === null || !trigger.isPositive() || !trigger.isMultipleOf(Decimal.parse(rules.tickSize))) throw new AppError(ErrorCodes.INVALID_PRICE, `triggerPrice must be a positive multiple of ${rules.tickSize}`, 400);
      if ((dir === 'RISE' && !trigger.gt(ref)) || (dir === 'FALL' && !trigger.lt(ref))) throw new AppError(ErrorCodes.INVALID_PRICE, `triggerPrice is on the wrong side of the market for direction ${dir ?? '?'}`, 400);
    }
    // Both venue snapshots and individual trades may arrive first. Evaluate
    // each independently so a partial fill at a higher price is never repriced
    // as if it had executed at the proposed amendment price.
    const tradeTotals = this.store.tradeTotals(row.id);
    const reported = { qty: Decimal.parse(latest.cum_exec_qty), value: Decimal.parse(latest.cum_exec_value) };
    const unit = this.notionalOf(row.symbol, row.order_type, Decimal.ONE, price, trigger);
    let notional = qty.mul(unit);
    for (const filled of [reported, tradeTotals]) {
      if (qty.lt(filled.qty)) throw new AppError(ErrorCodes.INVALID_QUANTITY, 'Amended quantity cannot be below filled quantity', 400);
      const exposure = filled.value.add(qty.sub(filled.qty).mul(unit));
      if (exposure.gt(notional)) notional = exposure;
    }
    if (notional.gt(this.o.risk.maxOrderNotional)) throw riskError('ORDER_NOTIONAL', 'Order value exceeds the LIVE limit per order');
    if (this.o.venue.sendWait(creds, 'amend') > 0) throw new AppError(ErrorCodes.RATE_LIMITED, 'Venue rate limit window for this account; not sent, retry later', 429, { retryAfterMs: Math.max(1_000, this.o.venue.sendWait(creds, 'amend')) });
    const before = Decimal.parse(row.notional_estimate);
    const realized = reported.value.gt(tradeTotals.value) ? reported.value : tradeTotals.value;
    const effectiveBefore = realized.gt(before) ? realized : before;
    // Check and reserve atomically: keep the order's daily high-water notional.
    // A smaller amendment cannot undo exposure that may already have traded.
    this.store.db.transaction(() => {
      authorize?.(row.category);
      this.checkStatic(row);
      const increase = notional.gt(effectiveBefore) ? notional.sub(effectiveBefore) : Decimal.ZERO;
      if (increase.isPositive()) this.checkLimits(userId, increase);
      this.store.setNotional(row.id, (notional.gt(before) ? notional : before).toString());
      this.store.event(row.id, userId, row.state, row.state, 'amend_requested', 'api', { qty: change.qty, price: change.price, reserved: (notional.gt(before) ? notional : before).toString() });
    });
    try {
      await this.o.venue.amendOrder(creds, { category: row.category, symbol: row.symbol, orderLinkId: row.order_link_id, qty: change.qty, price: change.price, triggerPrice: newTrigger });
    } catch (error) {
      if (error instanceof LiveClosedError || (isVenueError(error) && error.definitive)) {
        this.store.setNotional(row.id, before.toString());
        this.store.event(row.id, userId, row.state, row.state, 'amend_refused', 'venue_rest', { kind: isVenueError(error) ? error.kind : 'LIVE_TRADING_CLOSED', retCode: isVenueError(error) ? error.retCode : null });
        throw error instanceof LiveClosedError ? error : toAppError(error);
      }
      // Unknown outcome: the larger reservation stays.
      this.store.event(row.id, userId, row.state, row.state, 'amend_outcome_unknown', 'venue_rest', { kind: isVenueError(error) ? error.kind : 'UNEXPECTED' });
      return this.view(await this.resolve(this.store.order(userId, orderId) ?? row, creds, 'venue_rest'));
    }
    const current = this.store.order(userId, orderId) ?? row;
    this.store.event(row.id, userId, current.state, current.state, 'amend_acked', 'venue_rest');
    // An amend ACK is not execution confirmation. Even a confirmed reduction does
    // not undo previously submitted exposure, so keep the daily high-water mark.
    return this.view(await this.resolve(this.store.order(userId, orderId) ?? current, creds, 'venue_rest'));
  }

  async cancel(userId: string, orderId: string): Promise<LiveOrderView> {
    const row = this.store.order(userId, orderId);
    if (row === undefined) throw new AppError(ErrorCodes.NOT_FOUND, 'Not found', 404);
    if (TERMINAL_STATES.has(row.state)) throw new AppError(ErrorCodes.ORDER_NOT_OPEN, 'The order is not open', 409);
    const creds = this.credsForOrder(row);
    const wait = this.o.venue.sendWait(creds, 'cancel');
    if (wait > 0) throw new AppError(ErrorCodes.RATE_LIMITED, 'Venue rate limit window for this account; not sent, retry later', 429, { retryAfterMs: Math.max(1_000, wait) });
    this.store.event(row.id, userId, row.state, row.state, 'cancel_requested', 'api');
    try {
      await this.o.venue.cancelOrder(creds, refOf(row));
      this.store.event(row.id, userId, row.state, row.state, 'cancel_acked', 'venue_rest');
    } catch (error) {
      if (error instanceof LiveClosedError) throw error;
      if (isVenueError(error) && error.definitive && error.kind !== 'ORDER_NOT_FOUND' && error.kind !== 'ORDER_NOT_OPEN') {
        this.store.event(row.id, userId, row.state, row.state, error.kind === 'LOCAL_RATE_LIMITED' ? 'cancel_not_sent' : 'cancel_refused', 'venue_rest', { kind: error.kind, retCode: error.retCode });
        throw toAppError(error);
      }
      this.store.event(row.id, userId, row.state, row.state, 'cancel_outcome_check', 'venue_rest', { kind: isVenueError(error) ? error.kind : 'UNEXPECTED' });
    }
    // Cancel acks are asynchronous: read the actual state.
    return this.view(await this.resolve(this.store.order(userId, orderId) ?? row, creds, 'venue_rest'));
  }

  // ------------------------------------------------------------------ venue events
  private flag(kind: string, userId: string | null, orderId: string | null, local: string | null, venue: string | null, details: Record<string, unknown> = {}): void {
    if (this.store.flag(kind, userId, orderId, local, venue, details)) {
      this.o.logger.warn('LIVE reconciliation issue flagged', { kind, orderId });
      this.o.onIssue?.(kind, userId);
    }
  }

  /** Applies the venue's view of one order. Returns what happened (for tests and metrics). */
  applyVenueOrder(vo: VenueOrder, source: EventSource, linkId: string): 'external' | 'stale' | 'unchanged' | 'applied' | 'conflict' {
    const local = this.store.orderByLinkId(vo.orderLinkId);
    // Matched by (link, orderLinkId): an event of one venue account never moves an order of another.
    if (local === undefined || local.link_id !== linkId) {
      if (vo.orderLinkId.startsWith('vx-')) this.flag('UNKNOWN_ORDER_FOR_LINK', local?.user_id ?? null, local?.id ?? null, local?.link_id ?? null, linkId, { orderLinkId: vo.orderLinkId });
      return local === undefined ? 'external' : 'conflict';
    }
    if (local.venue_order_id !== null && local.venue_order_id !== vo.venueOrderId) {
      this.flag('VENUE_ORDER_ID_MISMATCH', local.user_id, local.id, local.venue_order_id, vo.venueOrderId);
      return 'conflict';
    }
    if (local.symbol !== vo.symbol || local.side !== vo.side || local.category !== vo.category) {
      this.flag('ORDER_FIELDS_MISMATCH', local.user_id, local.id, `${local.category}/${local.symbol}/${local.side}`, `${vo.category}/${vo.symbol}/${vo.side}`);
      return 'conflict';
    }
    if (local.venue_updated_at !== null && vo.updatedTime < local.venue_updated_at) return 'stale';
    const changed = local.cum_exec_qty !== vo.cumExecQty || local.cum_exec_value !== vo.cumExecValue || local.venue_status !== vo.venueStatus || local.qty !== vo.qty || (local.order_type === 'LIMIT' && local.price !== vo.price) || local.venue_order_id === null || (vo.triggerPrice !== null && local.trigger_price !== vo.triggerPrice);
    if (vo.state === local.state && !changed) return 'unchanged';
    if (TERMINAL_STATES.has(local.state)) {
      if (vo.state === local.state && local.cum_exec_qty === vo.cumExecQty) return 'unchanged';
      this.flag('STATE_CONFLICT', local.user_id, local.id, local.state, vo.venueStatus, { cumExecQty: vo.cumExecQty });
      return 'conflict';
    }
    if (!canTransition(local.state, vo.state)) {
      this.flag('STATE_CONFLICT', local.user_id, local.id, local.state, vo.venueStatus);
      return 'conflict';
    }
    this.store.transition(
      local,
      vo.state,
      `venue_${vo.venueStatus}`,
      source,
      {
        venue_order_id: local.venue_order_id ?? vo.venueOrderId,
        venue_status: vo.venueStatus,
        cum_exec_qty: vo.cumExecQty,
        cum_exec_value: vo.cumExecValue,
        avg_price: vo.avgPrice,
        venue_updated_at: vo.updatedTime,
        qty: vo.qty,
        ...(local.order_type === 'LIMIT' ? { price: vo.price } : {}),
        ...(vo.triggerPrice !== null ? { trigger_price: vo.triggerPrice } : {}),
        ...(vo.state === 'REJECTED' ? { reject_code: 'VENUE_REJECTED', reject_reason: vo.rejectReason ?? 'Rejected by the venue' } : {}),
      },
      { cumExecQty: vo.cumExecQty },
    );
    return 'applied';
  }

  /** Records fills once per venue execution id. Returns how many were new. */
  applyExecutions(executions: readonly VenueExecution[], source: 'venue_rest' | 'venue_ws', linkId: string): number {
    let added = 0;
    for (const e of executions) {
      const local = this.store.orderByLinkId(e.orderLinkId);
      if (local === undefined || local.link_id !== linkId) {
        if (e.orderLinkId.startsWith('vx-')) this.flag('UNKNOWN_EXECUTION_FOR_LINK', local?.user_id ?? null, local?.id ?? null, local?.link_id ?? null, linkId, { execId: e.execId });
        continue;
      }
      if (this.store.insertExecution(local.user_id, local.id, e, source)) {
        added += 1;
        this.store.noteExecTime(local.link_id, e.execTime);
      }
    }
    return added;
  }

  // ------------------------------------------------------------------ resync, reconciliation, recovery
  categories(): LiveCategory[] {
    return this.o.risk.derivativesAllowed() ? ['spot', 'linear'] : ['spot'];
  }

  /** Full REST resync of one link: open orders, pending orders, executions since last seen, balances, positions. */
  async resync(link: LinkRow, creds: VenueCredentials): Promise<void> {
    const now = this.o.clock.now();
    for (const category of this.categories()) {
      const open = await this.o.venue.getOpenOrders(creds, category);
      const seen = new Set<string>();
      for (const vo of open) {
        seen.add(vo.orderLinkId);
        this.applyVenueOrder(vo, 'venue_rest', link.id);
      }
      for (const pending of this.store.pendingOrders(link.id).filter((o) => o.category === category && !seen.has(o.order_link_id))) {
        const resolved = await this.resolve(pending, creds, 'venue_rest');
        if ((resolved.state === 'ACKED' || resolved.state === 'PARTIALLY_FILLED' || resolved.state === 'UNTRIGGERED') && resolved.updated_at === pending.updated_at) {
          // Open locally, not open at the venue, and the venue's own record did not move it: flag, never guess.
          this.flag('ORDER_MISSING_AT_VENUE', resolved.user_id, resolved.id, resolved.state, 'not open');
        }
      }
      const last = this.store.streamState(link.id)?.last_exec_time ?? link.created_at;
      const start = Math.max(last - 60_000, now - SEVEN_DAYS + 60_000);
      this.applyExecutions(await this.o.venue.getExecutions(creds, { category, startTime: start, endTime: now }), 'venue_rest', link.id);
      if (category !== 'spot') this.store.replacePositions(link.id, link.user_id, category, await this.o.venue.getPositions(creds, category));
    }
    this.store.replaceBalances(link.id, link.user_id, await this.o.venue.getBalances(creds), now);
    this.store.noteResync(link.id);
  }

  /** Resync + checks of every active link. Differences are flagged, never silently fixed. */
  async reconcile(onLinkResynced?: (linkId: string) => void): Promise<{ links: number; failed: number }> {
    let failed = 0;
    const active = this.store.activeLinks();
    for (const link of active) {
      const opened = this.o.links.open(link);
      if (opened === null) {
        failed += 1;
        continue;
      }
      try {
        await this.resync(link, opened.creds);
        onLinkResynced?.(link.id);
        for (const order of this.store.db.all<OrderRow>("SELECT * FROM live_orders WHERE link_id = ? AND state = 'FILLED' AND updated_at >= ? ORDER BY updated_at DESC LIMIT 500", link.id, this.o.clock.now() - SEVEN_DAYS)) {
          const sum = this.store.filledQty(order.id);
          if (!sum.eq(Decimal.parse(order.cum_exec_qty))) this.flag('FILL_SUM_MISMATCH', order.user_id, order.id, sum.toString(), order.cum_exec_qty);
        }
      } catch (error) {
        if (error instanceof LiveClosedError) throw error;
        failed += 1;
        this.o.logger.warn('LIVE reconciliation of a link failed', { linkId: link.id, kind: isVenueError(error) ? error.kind : 'UNEXPECTED' });
      }
    }
    return { links: active.length, failed };
  }

  /**
   * Crash recovery (startup): CREATED was never sent (SENT is written before the request) → REJECTED;
   * SENT / UNKNOWN → resolved by querying orderLinkId.
   */
  async recover(): Promise<{ notSent: number; resolved: number; stillUnknown: number }> {
    let notSent = 0;
    let resolved = 0;
    let stillUnknown = 0;
    for (const row of this.store.pendingOrders()) {
      if (row.state === 'CREATED') {
        this.store.transition(row, 'REJECTED', 'not_sent_before_restart', 'recovery', { reject_code: 'NOT_SENT', reject_reason: 'The server stopped before the order was sent' });
        notSent += 1;
        continue;
      }
      if (row.state !== 'SENT' && row.state !== 'UNKNOWN') continue;
      const link = this.store.linkById(row.link_id);
      const opened = link === undefined ? null : this.o.links.open(link);
      if (opened === null) {
        this.flag('RECOVERY_NO_CREDENTIALS', row.user_id, row.id, row.state, null);
        stillUnknown += 1;
        continue;
      }
      const start = row.state === 'SENT' ? this.store.transition(row, 'UNKNOWN', 'restart_outcome_unknown', 'recovery') : row;
      const after = await this.resolve(start, opened.creds, 'recovery');
      if (after.state === 'UNKNOWN') stillUnknown += 1;
      else resolved += 1;
    }
    return { notSent, resolved, stillUnknown };
  }

  // ------------------------------------------------------------------ venue-reported reads
  async balances(userId: string): Promise<{ items: unknown[]; stale: boolean; error: string | null }> {
    const { link, creds } = this.creds(userId);
    let error: string | null = null;
    try {
      this.store.replaceBalances(link.id, userId, await this.o.venue.getBalances(creds), this.o.clock.now());
    } catch (e) {
      if (e instanceof LiveClosedError) throw e;
      error = isVenueError(e) ? e.kind : 'UNEXPECTED';
    }
    const items = this.store.balances(link.id).map((b) => ({ mode: 'LIVE', source: 'venue-reported', coin: b.coin, walletBalance: b.wallet_balance, locked: b.locked, equity: b.equity, usdValue: b.usd_value, venueReportedAt: b.venue_reported_at, fetchedAt: b.fetched_at }));
    return { items, stale: error !== null, error };
  }

  async positions(userId: string): Promise<{ items: unknown[]; stale: boolean; error: string | null }> {
    const { link, creds } = this.creds(userId);
    let error: string | null = null;
    for (const category of this.categories().filter((c) => c !== 'spot')) {
      try {
        this.store.replacePositions(link.id, userId, category, await this.o.venue.getPositions(creds, category));
      } catch (e) {
        if (e instanceof LiveClosedError) throw e;
        error = isVenueError(e) ? e.kind : 'UNEXPECTED';
      }
    }
    const items = this.store.positions(link.id).map((p) => ({ mode: 'LIVE', source: 'venue-reported', ...p }));
    return { items, stale: error !== null, error };
  }
}
