/**
 * LIVE trading — HTTP routes under /v1/live (and the LIVE admin flags under /v1/admin/live). Mounted by
 * the mode router into the route table of http-api.ts. Documented in backend/docs/API.md.
 *
 * Every route except GET /v1/live/status and DELETE /v1/live/links/{id} evaluates ALL activation gates
 * first (src/live-trading/gates.ts); a closed gate answers 403 LIVE_TRADING_CLOSED with machine-readable
 * reasons and nothing is sent to the venue. The two exceptions send nothing to the venue: the status
 * reports which gates are closed, and unlinking only wipes the stored secret (a user must always be
 * able to remove a key, even while LIVE is closed).
 *
 * There are no deposit, withdrawal or transfer routes: VeltriX holds no client funds.
 */
import type { IncomingMessage } from 'node:http';
import type { AuthContext } from '../accounts/accounts-service.ts';
import { AppError, ErrorCodes } from '../common/errors.ts';
import { RateLimiter } from '../common/rate-limiter.ts';
import type { BodyReader } from '../common/validate.ts';
import { badRequest, intParam } from '../common/validate.ts';
import { LIVE_FLAGS } from '../admin/feature-flags.ts';
import type { LiveFlagKey } from '../admin/feature-flags.ts';
import { toAppError } from './access.ts';
import { tradeAction } from './compliance.ts';
import type { ComplianceAction } from './compliance.ts';
import { LiveClosedError } from './gated-venue.ts';
import type { LiveTradingModule } from './module.ts';
import type { PlaceInput } from './orders.ts';
import type { LiveCategory, LiveOrderType, LiveSide, LiveTimeInForce, OrderConditions, TriggerKind } from './types.ts';

interface LiveCtx {
  readonly req: IncomingMessage;
  readonly url: URL;
  readonly ip: string;
  readonly params: readonly string[];
  readonly auth: AuthContext;
  body(): Promise<BodyReader>;
}

export interface LiveRoute<R> {
  readonly method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  readonly pattern: RegExp;
  readonly auth: boolean;
  readonly handler: (ctx: LiveCtx) => Promise<R> | R;
}

export interface LiveRouteDeps<R> {
  readonly live: LiveTradingModule;
  ok(data: unknown, status?: number): R;
  /** Password re-check of a signed-in user (with the re-check lockout). */
  confirmPassword(userId: string, password: string, ip: string): Promise<unknown>;
  /** Staff gate (role + permission + two-factor sign-in). */
  staff(auth: AuthContext, permission: 'flags.manage' | 'overview.read' | 'finance.read', ip: string): unknown;
  audit(event: 'live.link_added' | 'live.link_removed' | 'live.order_placed' | 'live.order_amend_requested' | 'live.order_cancel_requested' | 'admin.flag_changed', context: { userId: string; ip: string; details?: Record<string, string | number | boolean | null> }): void;
  readonly now: () => number;
  /** Admin flag store (LIVE flags only). */
  readonly flags: { listLive(): unknown[]; setLive(key: LiveFlagKey, enabled: boolean, by: string): void };
}

const ORDER_ID_RE = /^live_ord_[A-Za-z0-9-]{8,64}$/;
const LINK_ID_RE = /^live_lnk_[A-Za-z0-9-]{8,64}$/;
const IDEMPOTENCY_RE = /^[A-Za-z0-9_-]{8,64}$/;
const DECIMAL_RE = /^\d{1,20}(\.\d{1,20})?$/;
const PASSWORD_FIELD = { min: 1, max: 128, trim: false } as const;

function parseOrder(reader: BodyReader): PlaceInput {
  const idempotencyKey = reader.string('idempotencyKey', { max: 64, pattern: IDEMPOTENCY_RE, hint: 'idempotencyKey: 8-64 characters, letters, digits, "_" or "-"' });
  const category = (reader.optionalString('category', { max: 10, pattern: /^(spot|linear)$/, hint: 'category: spot or linear' }) ?? 'spot') as LiveCategory;
  const symbol = reader.string('symbol', { max: 20, pattern: /^[A-Z0-9]{4,20}$/, hint: 'symbol like BTCUSDT' });
  const side = reader.string('side', { max: 4, pattern: /^(BUY|SELL)$/, hint: 'side: BUY or SELL' }) as LiveSide;
  const type = reader.string('type', { max: 6, pattern: /^(MARKET|LIMIT)$/, hint: 'type: MARKET or LIMIT' }) as LiveOrderType;
  const qty = reader.string('qty', { max: 42, pattern: DECIMAL_RE, hint: 'qty: a decimal string like "0.001"' });
  const price = reader.optionalString('price', { max: 42, pattern: DECIMAL_RE, hint: 'price: a decimal string like "60000.5"' }) ?? null;
  const timeInForce = (reader.optionalString('timeInForce', { max: 9, pattern: /^(GTC|IOC|FOK|POST_ONLY)$/, hint: 'timeInForce: GTC, IOC, FOK or POST_ONLY' }) ?? 'GTC') as LiveTimeInForce;
  const conditions: { trigger?: OrderConditions['trigger']; takeProfit?: OrderConditions['takeProfit']; stopLoss?: OrderConditions['stopLoss'] } = {};
  const trigger = reader.optionalObject('trigger');
  if (trigger !== undefined) {
    const kind = (trigger.optionalString('kind', { max: 10, pattern: /^(STOP|TPSL_ORDER)$/, hint: 'trigger.kind: STOP or TPSL_ORDER' }) ?? 'STOP') as TriggerKind;
    const tPrice = trigger.string('price', { max: 42, pattern: DECIMAL_RE, hint: 'trigger.price: a decimal string' });
    const direction = trigger.string('direction', { max: 4, pattern: /^(RISE|FALL)$/, hint: 'trigger.direction: RISE or FALL' }) as 'RISE' | 'FALL';
    trigger.finish();
    conditions.trigger = { kind, price: tPrice, direction };
  }
  for (const name of ['takeProfit', 'stopLoss'] as const) {
    const leg = reader.optionalObject(name);
    if (leg === undefined) continue;
    const legPrice = leg.string('price', { max: 42, pattern: DECIMAL_RE, hint: `${name}.price: a decimal string` });
    const limitPrice = leg.optionalString('limitPrice', { max: 42, pattern: DECIMAL_RE, hint: `${name}.limitPrice: a decimal string` }) ?? null;
    leg.finish();
    conditions[name] = { price: legPrice, limitPrice };
  }
  reader.finish();
  return { idempotencyKey, category, symbol, side, type, qty, price, timeInForce, ...(Object.keys(conditions).length > 0 ? { conditions } : {}) };
}

export function liveRoutes<R>(deps: LiveRouteDeps<R>): Array<LiveRoute<R>> {
  const { live, ok } = deps;
  const orderLimiter = new RateLimiter({ capacity: 10, refillPerSec: 1, maxKeys: 50_000, now: deps.now });

  /** Every gate, every request. Closed → 403 with the reasons; nothing reaches the venue. */
  const gate = (auth: LiveCtx['auth'], ip: string, action: ComplianceAction = 'live.trade_spot', requireLink = true): void => {
    const result = live.gates.forUser(auth.userId, { requireLink, action, sessionId: auth.sessionId, ip });
    if (!result.open) throw new AppError(ErrorCodes.LIVE_TRADING_CLOSED, 'LIVE trading is closed for this account', 403, { reasons: result.reasons });
  };
  /** Critical LIVE actions: this session authenticated with a second factor, plus the password again. */
  const stepUp = async (auth: LiveCtx['auth'], password: string, ip: string): Promise<void> => {
    if (!live.gates.sessionStrong(auth.userId, auth.sessionId)) throw new AppError(ErrorCodes.LIVE_TRADING_CLOSED, 'Sign in with two-factor authentication or a passkey first', 403, { reasons: [{ code: 'STRONG_AUTH_REQUIRED' }] });
    await deps.confirmPassword(auth.userId, password, ip);
  };
  /** Maps a gate closing mid-request and venue failures to the API answer. */
  const guarded = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof LiveClosedError) throw new AppError(ErrorCodes.LIVE_TRADING_CLOSED, 'LIVE trading is closed', 403, { reasons: error.reasons });
      throw toAppError(error);
    }
  };
  const orderParam = (params: readonly string[]): string => {
    const id = params[0] ?? '';
    if (!ORDER_ID_RE.test(id)) throw new AppError(ErrorCodes.NOT_FOUND, 'Not found', 404);
    return id;
  };
  const throttle = (userId: string): void => {
    const take = orderLimiter.take(`live:${userId}`);
    if (!take.allowed) throw new AppError(ErrorCodes.RATE_LIMITED, 'Too many LIVE order requests', 429, { retryAfterMs: take.retryAfterMs });
  };
  const liveOk = (data: unknown, status = 200): R => ok({ mode: 'LIVE', ...((data as object) ?? {}) }, status);

  return [
    { method: 'GET', pattern: /^\/v1\/live\/status$/, auth: true, handler: ({ auth, ip }) => ok(live.status(auth.userId, auth.sessionId, ip)) },
    {
      method: 'GET',
      pattern: /^\/v1\/live\/links$/,
      auth: true,
      handler: async ({ auth, ip }) => {
        await gate(auth, ip, 'live.link_account', false);
        return liveOk({ items: live.store.links(auth.userId).map((l) => live.links.view(l)) });
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/live\/links$/,
      auth: true,
      handler: async ({ auth, ip, body }) => {
        const reader = await body();
        const apiKey = reader.string('apiKey', { max: 64, pattern: /^[A-Za-z0-9]{8,64}$/, hint: 'apiKey: the API key created on the venue' });
        const apiSecret = reader.string('apiSecret', { max: 128, pattern: /^[A-Za-z0-9]{8,128}$/, hint: 'apiSecret: the API secret created on the venue', trim: false });
        const password = reader.string('password', PASSWORD_FIELD);
        reader.finish();
        await gate(auth, ip, 'live.link_account', false);
        await stepUp(auth, password, ip);
        const view = await guarded(() => live.apiKeys.link(auth.userId, { apiKey, apiSecret }));
        deps.audit('live.link_added', { userId: auth.userId, ip, details: { linkId: view.linkId, method: 'api_key', canTrade: view.canTrade } });
        return ok({ link: view }, 201);
      },
    },
    {
      method: 'DELETE',
      pattern: /^\/v1\/live\/links\/([^/]+)$/,
      auth: true,
      handler: async ({ auth, ip, params, body }) => {
        const id = params[0] ?? '';
        const reader = await body();
        const password = reader.string('password', PASSWORD_FIELD);
        reader.finish();
        // Not gated by the release gates (removing a key must always be possible; sends nothing to the venue),
        // but a critical action: second-factor session + password. Refused (409) while the link has open orders.
        if (!LINK_ID_RE.test(id) || live.store.link(auth.userId, id) === undefined) throw new AppError(ErrorCodes.NOT_FOUND, 'Not found', 404);
        await stepUp(auth, password, ip);
        if (!live.unlink(auth.userId, id)) throw new AppError(ErrorCodes.NOT_FOUND, 'Not found', 404);
        deps.audit('live.link_removed', { userId: auth.userId, ip, details: { linkId: id } });
        return ok({ unlinked: true });
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/live\/links\/([^/]+)\/cancel-all$/,
      auth: true,
      handler: async ({ auth, ip, params }) => {
        const id = params[0] ?? '';
        if (!LINK_ID_RE.test(id)) throw new AppError(ErrorCodes.NOT_FOUND, 'Not found', 404);
        // Risk-reducing: only ownership, a valid session and the link of the orders (see the cancel path in gates.ts).
        throttle(auth.userId);
        const results = await guarded(() => live.cancelAll(auth.userId, id));
        for (const r of results) deps.audit('live.order_cancel_requested', { userId: auth.userId, ip, details: { orderId: r.orderId, state: r.state } });
        return liveOk({ results });
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/live\/oauth\/authorize$/,
      auth: true,
      handler: async ({ auth, ip }) => {
        await gate(auth, ip, 'live.link_account', false);
        return liveOk(live.oauth.authorizeUrl(auth.userId));
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/live\/oauth\/callback$/,
      auth: true,
      handler: async ({ auth, ip, body }) => {
        const reader = await body();
        const code = reader.string('code', { max: 512, pattern: /^[A-Za-z0-9._~-]{4,512}$/, hint: 'code from the redirect' });
        const state = reader.string('state', { max: 64, pattern: /^[A-Za-z0-9_-]{16,64}$/, hint: 'state from the redirect' });
        reader.finish();
        await gate(auth, ip, 'live.link_account', false);
        const view = await guarded(() => live.oauth.callback(auth.userId, code, state));
        deps.audit('live.link_added', { userId: auth.userId, ip, details: { linkId: view.linkId, method: 'broker_oauth', canTrade: view.canTrade } });
        return ok({ link: view }, 201);
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/live\/balances$/,
      auth: true,
      handler: async ({ auth, ip }) => {
        await gate(auth, ip);
        return liveOk(await guarded(() => live.orders.balances(auth.userId)));
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/live\/positions$/,
      auth: true,
      handler: async ({ auth, ip }) => {
        await gate(auth, ip);
        return liveOk(await guarded(() => live.orders.positions(auth.userId)));
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/live\/orders$/,
      auth: true,
      handler: async ({ auth, ip, url }) => {
        await gate(auth, ip);
        const before = url.searchParams.get('before');
        if (before !== null && !/^\d{1,16}$/.test(before)) throw badRequest('before must be a timestamp (ms)');
        const rows = live.store.orders(auth.userId, intParam(url, 'limit', 50, 1, 200), before === null ? null : Number(before));
        return liveOk({ items: rows.map((r) => live.orders.view(r)), nextBefore: rows.length > 0 ? (rows[rows.length - 1]?.created_at ?? null) : null });
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/live\/orders$/,
      auth: true,
      handler: async ({ auth, ip, body }) => {
        const input = parseOrder(await body());
        await gate(auth, ip, tradeAction(input.category));
        throttle(auth.userId);
        const outcome = await guarded(() => live.orders.place(auth.userId, input, (category) => gate(auth, ip, tradeAction(category))));
        if (!outcome.replayed) deps.audit('live.order_placed', { userId: auth.userId, ip, details: { orderId: outcome.order.orderId, symbol: outcome.order.symbol, side: outcome.order.side, state: outcome.order.state } });
        return liveOk({ order: outcome.order, replayed: outcome.replayed }, outcome.replayed ? 200 : outcome.order.state === 'UNKNOWN' ? 202 : 201);
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/live\/orders\/([^/]+)$/,
      auth: true,
      handler: async ({ auth, ip, params }) => {
        await gate(auth, ip);
        const row = live.store.order(auth.userId, orderParam(params));
        if (row === undefined) throw new AppError(ErrorCodes.NOT_FOUND, 'Not found', 404);
        return liveOk({ order: live.orders.view(row), events: live.store.events(row.id), executions: live.store.executions(auth.userId, row.id, 500) });
      },
    },
    {
      method: 'PATCH',
      pattern: /^\/v1\/live\/orders\/([^/]+)$/,
      auth: true,
      handler: async ({ auth, ip, params, body }) => {
        const id = orderParam(params);
        const reader = await body();
        const qty = reader.optionalString('qty', { max: 42, pattern: DECIMAL_RE, hint: 'qty: a decimal string' }) ?? null;
        const price = reader.optionalString('price', { max: 42, pattern: DECIMAL_RE, hint: 'price: a decimal string' }) ?? null;
        const triggerPrice = reader.optionalString('triggerPrice', { max: 42, pattern: DECIMAL_RE, hint: 'triggerPrice: a decimal string' }) ?? null;
        reader.finish();
        if (qty === null && price === null && triggerPrice === null) throw badRequest('qty, price or triggerPrice is required');
        const owned = live.store.order(auth.userId, id);
        await gate(auth, ip, tradeAction(owned?.category ?? 'spot'));
        throttle(auth.userId);
        const order = await guarded(() => live.orders.amend(auth.userId, id, { qty, price, triggerPrice }, (category) => gate(auth, ip, tradeAction(category))));
        deps.audit('live.order_amend_requested', { userId: auth.userId, ip, details: { orderId: id } });
        return liveOk({ order });
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/live\/orders\/([^/]+)\/cancel$/,
      auth: true,
      handler: async ({ auth, ip, params }) => {
        const id = orderParam(params);
        // Risk-reducing: cancelling one's OWN existing order needs only a valid session, ownership (404
        // otherwise) and the order's link. It stays possible after the kill switch closed LIVE; the venue
        // call is still refused when LIVE is off in the environment or the signed gates file is invalid.
        throttle(auth.userId);
        const order = await guarded(() => live.orders.cancel(auth.userId, id));
        deps.audit('live.order_cancel_requested', { userId: auth.userId, ip, details: { orderId: id } });
        return liveOk({ order });
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/live\/executions$/,
      auth: true,
      handler: async ({ auth, ip, url }) => {
        await gate(auth, ip);
        return liveOk({ items: live.store.executions(auth.userId, null, intParam(url, 'limit', 100, 1, 500)) });
      },
    },
    // ------------------------------------------------------------ admin: LIVE flags and reconciliation
    {
      method: 'GET',
      pattern: /^\/v1\/admin\/live\/flags$/,
      auth: true,
      handler: ({ auth, ip }) => {
        deps.staff(auth, 'overview.read', ip);
        return ok({ items: deps.flags.listLive() });
      },
    },
    {
      method: 'PATCH',
      pattern: /^\/v1\/admin\/live\/flags\/([^/]+)$/,
      auth: true,
      handler: async ({ auth, ip, params, body }) => {
        deps.staff(auth, 'flags.manage', ip);
        const key = params[0] ?? '';
        if (!(LIVE_FLAGS as readonly string[]).includes(key)) throw new AppError(ErrorCodes.NOT_FOUND, 'Not found', 404);
        const reader = await body();
        const enabled = reader.optionalBoolean('enabled');
        const password = reader.string('password', PASSWORD_FIELD);
        reader.finish();
        if (enabled === undefined) throw badRequest('enabled must be true or false');
        // The existing critical-action confirmation (password re-check with lockout), from a session that
        // itself was authenticated with a second factor; then the audit entry.
        await stepUp(auth, password, ip);
        deps.flags.setLive(key as LiveFlagKey, enabled, auth.userId);
        deps.audit('admin.flag_changed', { userId: auth.userId, ip, details: { flag: key, enabled, live: true } });
        return ok({ items: deps.flags.listLive() });
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/admin\/live\/reconciliation$/,
      auth: true,
      handler: ({ auth, ip }) => {
        // Per-user order mismatches with amounts: financial records, admin only (not support or moderators).
        deps.staff(auth, 'finance.read', ip);
        return ok({ issues: live.store.openIssues(), venue: live.rawVenue.health() });
      },
    },
  ];
}

