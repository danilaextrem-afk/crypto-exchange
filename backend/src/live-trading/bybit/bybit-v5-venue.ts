/**
 * Bybit V5 adapter of the ExecutionVenue port.
 *
 *  - Signing: HMAC-SHA256 per the V5 guide; the signed string is the string that is sent.
 *  - Clock skew: the offset to Bybit's server time (GET /v5/market/time) is measured before the first
 *    signed request, refreshed periodically and after every retCode 10002; timestamps are local + offset.
 *  - Rate limits: X-Bapi-Limit-Status / X-Bapi-Limit / X-Bapi-Limit-Reset-Timestamp are tracked per path;
 *    an exhausted bucket refuses writes locally (nothing is sent) and makes reads wait (bounded).
 *  - Retries: ONLY for idempotent reads (bounded, backoff with jitter). Writes are never retried: an
 *    unknown outcome is thrown as a non-definitive VenueError and the caller resolves it by orderLinkId.
 *  - Strict response validation (parse.ts); retCode → typed VenueError (errors.ts).
 *  - Hosts: mainnet or testnet only. A 403 is surfaced as UNAVAILABLE_REGION; no alternate hosts, no proxies.
 */
import { createHash } from 'node:crypto';
import { backoffDelay } from '../../common/backoff.ts';
import type { Clock } from '../../common/clock.ts';
import type { Logger } from '../../common/logger.ts';
import { fromHttpStatus, fromRetCode, isRetryableRead, isVenueError, VenueError } from '../errors.ts';
import type { ExecutionsQuery, ExecutionVenue, PrivateStream } from '../execution-venue.ts';
import { spotOrderFilter } from '../types.ts';
import type { AmendOrderRequest, InstrumentRules, KeyInfo, LiveCategory, OrderRef, PlaceOrderRequest, PrivateEvent, VenueAck, VenueBalance, VenueCredentials, VenueEnv, VenueExecution, VenueHealth, VenueOrder, VenuePosition } from '../types.ts';
import { list, malformed, obj, parseEnvelope, parseExecution, parseInstrument, parseKeyInfo, parseOrder, parsePosition, parseServerTime, parseWallet } from './parse.ts';
import type { Envelope } from './parse.ts';
import { BybitPrivateStream } from './private-stream.ts';
import type { WsFactory } from './private-stream.ts';
import { queryString, signRest } from './signing.ts';
import type { VenueTransport } from './transport.ts';

export const BYBIT_HOSTS: Readonly<Record<VenueEnv, { readonly rest: string; readonly ws: string }>> = {
  mainnet: { rest: 'https://api.bybit.com', ws: 'wss://stream.bybit.com/v5/private' },
  testnet: { rest: 'https://api-testnet.bybit.com', ws: 'wss://stream-testnet.bybit.com/v5/private' },
};

export interface BybitVenueOptions {
  readonly env: VenueEnv;
  readonly restUrl: string;
  readonly wsUrl: string;
  readonly transport: VenueTransport;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly recvWindowMs?: number;
  readonly timeoutMs?: number;
  /** Reads only: extra attempts after the first. */
  readonly maxReadRetries?: number;
  /** Broker id for the documented `Referer` header; undefined = not sent (report §2.8). */
  readonly brokerId?: string;
  readonly wsFactory?: WsFactory;
  readonly sleep?: (ms: number) => Promise<void>;
  /** How long a read may wait for a rate-limit bucket to reset before failing, ms. */
  readonly maxRateWaitMs?: number;
  readonly clockSyncEveryMs?: number;
  /** Private stream timing (tests use short values). */
  readonly stream?: { readonly reconnect?: { readonly baseMs: number; readonly maxMs: number }; readonly stepTimeoutMs?: number; readonly pingIntervalMs?: number; readonly heartbeatTimeoutMs?: number };
}

interface Bucket {
  remaining: number | null;
  limit: number | null;
  resetAt: number | null;
}

export class BybitV5Venue implements ExecutionVenue {
  readonly id = 'bybit' as const;
  private readonly o: BybitVenueOptions;
  private readonly recvWindow: number;
  private readonly timeoutMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private offsetMs: number | null = null;
  private syncedAt = 0;
  private readonly buckets = new Map<string, Bucket>();
  private readonly instruments = new Map<string, { rules: InstrumentRules; at: number }>();
  private lastError: string | null = null;
  private lastOkAt: number | null = null;
  private ipBlockedUntil = 0;

  constructor(options: BybitVenueOptions) {
    this.o = options;
    this.recvWindow = options.recvWindowMs ?? 5_000;
    this.timeoutMs = options.timeoutMs ?? 8_000;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => options.clock.setTimeout(resolve, ms)));
  }

  // ------------------------------------------------------------------ low level

  private async syncClock(force = false): Promise<void> {
    const now = this.o.clock.now();
    if (!force && this.offsetMs !== null && now - this.syncedAt < (this.o.clockSyncEveryMs ?? 300_000)) return;
    const sentAt = this.o.clock.now();
    const response = await this.o.transport({ method: 'GET', url: `${this.o.restUrl}/v5/market/time`, headers: { accept: 'application/json' }, timeoutMs: this.timeoutMs });
    const receivedAt = this.o.clock.now();
    if (response.status !== 200) throw fromHttpStatus(response.status, response.text);
    const envelope = parseEnvelope(response.text);
    if (envelope.retCode !== 0) throw fromRetCode(envelope.retCode, envelope.retMsg);
    const server = parseServerTime(envelope);
    this.offsetMs = server - Math.round((sentAt + receivedAt) / 2);
    this.syncedAt = receivedAt;
    if (Math.abs(this.offsetMs) > 1_000) this.o.logger.warn('Clock offset to the venue is large; signed requests use the corrected time', { offsetMs: this.offsetMs });
  }

  private venueNow(): number {
    return this.o.clock.now() + (this.offsetMs ?? 0);
  }

  /**
   * API rate limits are per UID and per endpoint (docs v5/rate-limit, "rolling one-second window per UID"):
   * one bucket per (API key, path). A key stands for one UID; only a hash of it is kept.
   */
  private bucketKey(path: string, creds: VenueCredentials | null): string {
    return `${creds === null ? 'public' : createHash('sha256').update(creds.apiKey).digest('hex').slice(0, 16)}|${path}`;
  }

  private noteLimits(path: string, creds: VenueCredentials | null, header: (name: string) => string | null): void {
    const num = (name: string): number | null => {
      const v = header(name);
      return v !== null && /^\d{1,16}$/.test(v) ? Number(v) : null;
    };
    const remaining = num('x-bapi-limit-status');
    const limit = num('x-bapi-limit');
    const resetAt = num('x-bapi-limit-reset-timestamp');
    if (remaining === null && limit === null && resetAt === null) return;
    this.buckets.set(this.bucketKey(path, creds), { remaining, limit, resetAt });
  }

  /** ms to wait before this key may call this path again (0 = go). The IP ban window applies to everybody. */
  private rateWait(path: string, creds: VenueCredentials | null): number {
    const ipWait = Math.max(0, this.ipBlockedUntil - this.o.clock.now());
    const b = this.buckets.get(this.bucketKey(path, creds));
    const keyWait = b === undefined || b.remaining === null || b.remaining > 0 || b.resetAt === null ? 0 : Math.max(0, b.resetAt - this.venueNow());
    return Math.max(ipWait, keyWait);
  }

  /** For callers: how long a write of this kind must wait (0 = may be sent now). Nothing is sent. */
  sendWait(creds: VenueCredentials, op: 'create' | 'amend' | 'cancel'): number {
    return this.rateWait(`/v5/order/${op}`, creds);
  }

  private async signed(method: 'GET' | 'POST', path: string, creds: VenueCredentials, params: Record<string, string | number | undefined>): Promise<Envelope> {
    try {
      await this.syncClock();
    } catch (error) {
      // Nothing was signed or sent yet: a definitive failure of THIS request.
      const cause = isVenueError(error) ? error : new VenueError('NETWORK', 'Venue clock sync failed', { definitive: false });
      throw new VenueError(cause.kind, `Venue clock sync failed; request not sent (${cause.message})`, { definitive: true, retCode: cause.retCode, httpStatus: cause.httpStatus });
    }
    const wait = this.rateWait(path, creds);
    if (wait > 0) throw new VenueError('LOCAL_RATE_LIMITED', 'Rate limit window open for this key and endpoint; not sent', { definitive: true, retryAt: this.o.clock.now() + wait });
    const timestamp = this.venueNow();
    const payload = method === 'GET' ? queryString(params) : JSON.stringify(Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined)));
    const headers: Record<string, string> = {
      accept: 'application/json',
      'X-BAPI-API-KEY': creds.apiKey,
      'X-BAPI-TIMESTAMP': String(timestamp),
      'X-BAPI-RECV-WINDOW': String(this.recvWindow),
      'X-BAPI-SIGN': signRest(creds.apiSecret, timestamp, creds.apiKey, this.recvWindow, payload),
      ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
      ...(this.o.brokerId !== undefined ? { Referer: this.o.brokerId } : {}),
    };
    const url = method === 'GET' ? `${this.o.restUrl}${path}${payload === '' ? '' : `?${payload}`}` : `${this.o.restUrl}${path}`;
    let response;
    try {
      response = await this.o.transport({ method, url, headers, ...(method === 'POST' ? { body: payload } : {}), timeoutMs: this.timeoutMs });
    } catch (error) {
      this.lastError = isVenueError(error) ? error.kind : 'NETWORK';
      throw isVenueError(error) ? error : new VenueError('NETWORK', 'Venue request failed', { definitive: false });
    }
    this.noteLimits(path, creds, response.header);
    if (response.status !== 200) {
      const error = fromHttpStatus(response.status, response.text.slice(0, 500));
      // IP limit (docs: 403 "access too frequent" → stop and wait at least 10 minutes): applies to every key.
      if (error.kind === 'RATE_LIMITED' && error.httpStatus === 403) this.ipBlockedUntil = this.o.clock.now() + 600_000;
      this.lastError = error.kind;
      throw error;
    }
    const envelope = parseEnvelope(response.text);
    if (envelope.retCode !== 0) {
      const resetHeader = response.header('x-bapi-limit-reset-timestamp');
      const retryAt = resetHeader !== null && /^\d{1,16}$/.test(resetHeader) ? Number(resetHeader) : null;
      const error = fromRetCode(envelope.retCode, envelope.retMsg, retryAt);
      if (error.kind === 'RATE_LIMITED') this.buckets.set(this.bucketKey(path, creds), { remaining: 0, limit: null, resetAt: retryAt ?? this.venueNow() + 1_000 });
      if (error.kind === 'CLOCK_SKEW') this.offsetMs = null;
      this.lastError = error.kind;
      throw error;
    }
    this.lastOkAt = this.o.clock.now();
    this.lastError = null;
    return envelope;
  }

  /** Idempotent reads: bounded retries with backoff; waits (bounded) for an exhausted rate bucket. */
  private async read(path: string, creds: VenueCredentials | null, params: Record<string, string | number | undefined>): Promise<Envelope> {
    const max = this.o.maxReadRetries ?? 2;
    for (let attempt = 0; ; attempt++) {
      try {
        const wait = this.rateWait(path, creds);
        if (wait > 0) {
          if (wait > (this.o.maxRateWaitMs ?? 2_000)) throw new VenueError('LOCAL_RATE_LIMITED', 'Rate limit window open; not sent', { definitive: true, retryAt: this.o.clock.now() + wait });
          await this.sleep(wait);
        }
        return creds === null ? await this.publicGet(path, params) : await this.signed('GET', path, creds, params);
      } catch (error) {
        const venueError = isVenueError(error) ? error : new VenueError('NETWORK', 'Venue request failed', { definitive: false });
        if (attempt >= max || !isRetryableRead(venueError)) throw venueError;
        if (venueError.kind === 'CLOCK_SKEW') await this.syncClock(true);
        const delay = venueError.retryAt !== null ? Math.max(0, venueError.retryAt - this.o.clock.now()) : backoffDelay(attempt, { baseMs: 200, maxMs: 2_000, jitter: 'equal' }, () => this.o.clock.random());
        await this.sleep(Math.min(delay, this.o.maxRateWaitMs ?? 2_000));
      }
    }
  }

  private async publicGet(path: string, params: Record<string, string | number | undefined>): Promise<Envelope> {
    const qs = queryString(params);
    const response = await this.o.transport({ method: 'GET', url: `${this.o.restUrl}${path}${qs === '' ? '' : `?${qs}`}`, headers: { accept: 'application/json' }, timeoutMs: this.timeoutMs });
    if (response.status !== 200) throw fromHttpStatus(response.status, response.text.slice(0, 500));
    const envelope = parseEnvelope(response.text);
    if (envelope.retCode !== 0) throw fromRetCode(envelope.retCode, envelope.retMsg);
    return envelope;
  }

  /** A write: exactly one attempt. */
  private async write(path: string, creds: VenueCredentials, body: Record<string, string | number | undefined>): Promise<VenueAck> {
    const envelope = await this.signed('POST', path, creds, body);
    const result = envelope.result;
    const orderId = result.orderId;
    const orderLinkId = result.orderLinkId;
    if (typeof orderId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(orderId)) throw malformed('ack.orderId');
    if (typeof orderLinkId !== 'string' || orderLinkId !== body.orderLinkId) throw malformed('ack.orderLinkId does not match the request');
    return { venueOrderId: orderId, orderLinkId };
  }

  private async paged<T>(path: string, creds: VenueCredentials, params: Record<string, string | number | undefined>, parse: (item: unknown) => T, maxPages = 10): Promise<T[]> {
    const out: T[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < maxPages; page++) {
      const envelope = await this.read(path, creds, { ...params, ...(cursor !== undefined ? { cursor } : {}) });
      for (const item of list(envelope.result.list, `${path} list`)) out.push(parse(item));
      const next = envelope.result.nextPageCursor;
      if (typeof next !== 'string' || next === '') return out;
      if (next.length > 512) throw malformed('nextPageCursor');
      cursor = next;
    }
    throw malformed(`${path}: more than ${maxPages} pages`);
  }

  // ------------------------------------------------------------------ port

  async getBalances(creds: VenueCredentials): Promise<VenueBalance[]> {
    const envelope = await this.read('/v5/account/wallet-balance', creds, { accountType: 'UNIFIED' });
    return parseWallet(envelope.result.list);
  }

  async getOpenOrders(creds: VenueCredentials, category: LiveCategory): Promise<VenueOrder[]> {
    if (category === 'linear') return this.paged('/v5/order/realtime', creds, { category, openOnly: 0, limit: 50, settleCoin: 'USDT' }, (i) => parseOrder(i, category));
    // Spot: plain, conditional (StopOrder) and TP/SL (tpslOrder) orders are listed per orderFilter.
    const out = new Map<string, VenueOrder>();
    for (const orderFilter of ['Order', 'StopOrder', 'tpslOrder'] as const) {
      for (const o of await this.paged('/v5/order/realtime', creds, { category, openOnly: 0, limit: 50, orderFilter }, (i) => parseOrder(i, category))) out.set(o.venueOrderId, o);
    }
    return [...out.values()];
  }

  getOrderHistory(creds: VenueCredentials, category: LiveCategory, query: { startTime?: number; endTime?: number } = {}): Promise<VenueOrder[]> {
    return this.paged('/v5/order/history', creds, { category, limit: 50, startTime: query.startTime, endTime: query.endTime }, (i) => parseOrder(i, category));
  }

  getExecutions(creds: VenueCredentials, query: ExecutionsQuery): Promise<VenueExecution[]> {
    return this.paged('/v5/execution/list', creds, { category: query.category, orderLinkId: query.orderLinkId, startTime: query.startTime, endTime: query.endTime, limit: 100 }, (i) => parseExecution(i, query.category));
  }

  getPositions(creds: VenueCredentials, category: LiveCategory): Promise<VenuePosition[]> {
    if (category === 'spot') return Promise.resolve([]); // the position endpoint has no spot category (report §2.4)
    return this.paged('/v5/position/list', creds, { category, settleCoin: 'USDT', limit: 200 }, (i) => parsePosition(i, category));
  }

  placeOrder(creds: VenueCredentials, r: PlaceOrderRequest): Promise<VenueAck> {
    const tif = r.orderType === 'MARKET' ? 'IOC' : r.timeInForce === 'POST_ONLY' ? 'PostOnly' : r.timeInForce;
    const c = r.conditions ?? {};
    const tp = c.takeProfit;
    const sl = c.stopLoss;
    const tpsl: Record<string, string | undefined> =
      r.category === 'spot'
        ? {
            takeProfit: tp?.price,
            stopLoss: sl?.price,
            tpOrderType: tp === undefined ? undefined : tp.limitPrice !== null ? 'Limit' : 'Market',
            slOrderType: sl === undefined ? undefined : sl.limitPrice !== null ? 'Limit' : 'Market',
            tpLimitPrice: tp?.limitPrice ?? undefined,
            slLimitPrice: sl?.limitPrice ?? undefined,
          }
        : {
            takeProfit: tp?.price,
            stopLoss: sl?.price,
            // Limit TP/SL needs Partial mode; Full mode allows Market only (docs).
            tpslMode: tp === undefined && sl === undefined ? undefined : tp?.limitPrice != null || sl?.limitPrice != null ? 'Partial' : 'Full',
            tpOrderType: tp === undefined ? undefined : tp.limitPrice !== null ? 'Limit' : 'Market',
            slOrderType: sl === undefined ? undefined : sl.limitPrice !== null ? 'Limit' : 'Market',
            tpLimitPrice: tp?.limitPrice ?? undefined,
            slLimitPrice: sl?.limitPrice ?? undefined,
            tpTriggerBy: tp === undefined ? undefined : 'LastPrice',
            slTriggerBy: sl === undefined ? undefined : 'LastPrice',
          };
    const trigger =
      c.trigger === undefined
        ? {}
        : r.category === 'spot'
          ? { triggerPrice: c.trigger.price }
          : { triggerPrice: c.trigger.price, triggerDirection: c.trigger.direction === 'RISE' ? 1 : 2, triggerBy: 'LastPrice' };
    return this.write('/v5/order/create', creds, {
      category: r.category,
      symbol: r.symbol,
      side: r.side === 'BUY' ? 'Buy' : 'Sell',
      orderType: r.orderType === 'MARKET' ? 'Market' : 'Limit',
      qty: r.qty,
      price: r.orderType === 'LIMIT' ? (r.price ?? undefined) : undefined,
      timeInForce: tif,
      orderLinkId: r.orderLinkId,
      ...trigger,
      ...(r.category === 'spot' ? { isLeverage: 0, orderFilter: spotOrderFilter(c), ...(r.orderType === 'MARKET' ? { marketUnit: 'baseCoin' } : {}) } : { positionIdx: 0 }),
      ...Object.fromEntries(Object.entries(tpsl).filter(([, v]) => v !== undefined)),
    });
  }

  amendOrder(creds: VenueCredentials, r: AmendOrderRequest): Promise<VenueAck> {
    return this.write('/v5/order/amend', creds, { category: r.category, symbol: r.symbol, orderLinkId: r.orderLinkId, qty: r.qty ?? undefined, price: r.price ?? undefined, triggerPrice: r.triggerPrice ?? undefined });
  }

  cancelOrder(creds: VenueCredentials, r: OrderRef): Promise<VenueAck> {
    return this.write('/v5/order/cancel', creds, { category: r.category, symbol: r.symbol, orderLinkId: r.orderLinkId, ...(r.category === 'spot' ? { orderFilter: r.orderFilter ?? 'Order' } : {}) });
  }

  async getOrderStatus(creds: VenueCredentials, r: OrderRef): Promise<VenueOrder | null> {
    const filter = r.category === 'spot' ? { orderFilter: r.orderFilter ?? 'Order' } : {};
    const open = await this.read('/v5/order/realtime', creds, { category: r.category, symbol: r.symbol, orderLinkId: r.orderLinkId, ...filter });
    const found = list(open.result.list, 'realtime list').map((i) => parseOrder(i, r.category)).find((o) => o.orderLinkId === r.orderLinkId);
    if (found !== undefined) return found;
    const history = await this.read('/v5/order/history', creds, { category: r.category, symbol: r.symbol, orderLinkId: r.orderLinkId, ...filter });
    return list(history.result.list, 'history list').map((i) => parseOrder(i, r.category)).find((o) => o.orderLinkId === r.orderLinkId) ?? null;
  }

  async getInstrument(category: LiveCategory, symbol: string): Promise<InstrumentRules> {
    const key = `${category}:${symbol}`;
    const cached = this.instruments.get(key);
    if (cached !== undefined && this.o.clock.now() - cached.at < 3_600_000) return cached.rules;
    const envelope = await this.read('/v5/market/instruments-info', null, { category, symbol });
    const rules = parseInstrument(envelope.result, { category, symbol });
    this.instruments.set(key, { rules, at: this.o.clock.now() });
    return rules;
  }

  async getKeyInfo(creds: VenueCredentials): Promise<KeyInfo> {
    const envelope = await this.read('/v5/user/query-api', creds, {});
    return parseKeyInfo(obj(envelope.result, 'key info'));
  }

  openPrivateStream(creds: VenueCredentials, onEvent: (event: PrivateEvent) => void): PrivateStream {
    return new BybitPrivateStream({
      url: this.o.wsUrl,
      creds,
      clock: this.o.clock,
      logger: this.o.logger,
      onEvent,
      venueNow: () => this.venueNow(),
      ...(this.o.stream ?? {}),
      ...(this.o.wsFactory ? { wsFactory: this.o.wsFactory } : {}),
    });
  }

  health(): VenueHealth {
    const buckets = [...this.buckets.values()];
    const tightest = buckets.filter((b) => b.remaining !== null).sort((a, b) => (a.remaining ?? 0) - (b.remaining ?? 0))[0];
    return {
      venue: 'bybit',
      env: this.o.env,
      reachable: this.lastOkAt === null && this.lastError === null ? null : this.lastError === null,
      clockOffsetMs: this.offsetMs,
      rateLimit: { remaining: tightest?.remaining ?? null, limit: tightest?.limit ?? null, resetAt: tightest?.resetAt ?? null },
      lastError: this.lastError,
      checkedAt: this.lastOkAt,
    };
  }
}
