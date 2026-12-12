import { CATEGORY_LABEL, classifySupportText } from '../ai/support-classifier.ts';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AccountsService, AuthContext } from '../accounts/accounts-service.ts';
import type { AiService } from '../ai/ai-service.ts';
import { getArticle, searchArticles } from '../ai/help-center.ts';
import type { SupportService } from '../ai/support-service.ts';
import type { AuditLog } from '../security/audit-log.ts';
import type { SecurityMonitor } from '../security/security-monitor.ts';
import type { IntegrityReport } from '../ops/integrity.ts';
import { routeGroup } from '../ops/metrics.ts';
import type { MetricSample, Metrics } from '../ops/metrics.ts';
import type { WatchlistService } from '../watchlist/watchlist-service.ts';
import type { AlertInput, AlertsService } from '../alerts/alerts-service.ts';
import type { Clock } from '../common/clock.ts';
import { AppError, ErrorCodes, isAppError } from '../common/errors.ts';
import type { Logger } from '../common/logger.ts';
import { clientIp } from '../common/net.ts';
import { RateLimiter } from '../common/rate-limiter.ts';
import { badRequest, BodyReader, cursorParam, intParam, plainDecimalFromNumber } from '../common/validate.ts';
import { Decimal } from '../common/decimal.ts';
import type { AppConfig } from '../config/config.ts';
import type { AlertCondition, ApiErrorBody, TicketCategory, UserSettings } from '../contracts/api-types.ts';
import type { DemoLedger } from '../demo-trading/demo-ledger.ts';
import type { CoinGeckoGateway } from '../market-data/coingecko-gateway.ts';
import type { MarketHub, PairRuntime } from '../market-data/market-hub.ts';
import { CANDLE_INTERVALS, intervalMs } from '../market-data/candles.ts';
import type { CandleService } from '../market-data/candles.ts';
import type { MarketStatsService } from '../market-data/market-stats.ts';
import type { CandleInterval } from '../contracts/api-types.ts';
import type { NotificationsService } from '../notifications/notifications-service.ts';
import type { PortfolioService } from '../portfolio/portfolio-service.ts';
import type { ReconciliationService } from '../accounting/reconciliation.ts';
import type { AdminService, Permission, Role } from '../admin/admin-service.ts';
import { ROLES, TICKET_PRIORITY, TICKET_PROGRESS } from '../admin/admin-service.ts';
import type { FeatureFlags, FlagKey } from '../admin/feature-flags.ts';
import { FLAGS } from '../admin/feature-flags.ts';
import type { CommunityService } from '../community/community-service.ts';
import { communityRoutes } from '../community/community-routes.ts';
import type { ComplianceBundle } from '../compliance/compliance-service.ts';
import { complianceRoutes } from '../compliance/compliance-routes.ts';
import type { LiquidityAggregator } from '../liquidity/aggregator.ts';
import { loadIntelligence } from '../market-data/intelligence.ts';
import { JournalService, parseJournalUpdate } from '../journal/journal-service.ts';
import { parsePlaceOco, parsePlaceOrder } from './order-request.ts';
import type { FuturesService } from '../futures/futures-service.ts';
import { parseFuturesClose, parseFuturesOpen, parseFuturesPreview, parseFuturesProtect } from '../futures/futures-request.ts';
import { toBookView, toPublicConfig, toQuoteView, toStatusView } from './presenters.ts';
import type { PasskeyService } from '../security/webauthn/passkey-service.ts';
import { passkeyRoutes } from './passkey-routes.ts';
import { liveModeRoutes } from './mode-router.ts';
import type { LiveTradingModule } from './mode-router.ts';
import type { FuturesInstrument } from '../exchange/futures-settlement.ts';
import { isSpotOrderStatus } from '../exchange/sandbox-spot.ts';
import type { SandboxSpot } from '../exchange/sandbox-spot.ts';
import { isSpotSequence } from '../exchange/spot-command-queue.ts';
import { spotCandleStart } from '../exchange/spot-market-history.ts';

const INDEPENDENT_ENGINE_DISABLED = 'ENGINE_NOT_ENABLED';
const SPOT_REQUEST_ID = { max: 128, trim: false, pattern: /^[A-Za-z0-9._:-]+$/ };

export interface HttpApiOptions {
  readonly config: AppConfig;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly hub: MarketHub;
  readonly accounts: AccountsService;
  readonly ledger: DemoLedger;
  readonly portfolio: PortfolioService;
  readonly notifications: NotificationsService;
  readonly alerts: AlertsService;
  readonly gateway: CoinGeckoGateway;
  readonly ai: AiService;
  readonly support: SupportService;
  /** Security trail; optional so that tests can build the API without it. */
  readonly audit?: AuditLog;
  /** Favourite coins on the server (Phase 4); optional so that older tests can build the API without it. */
  readonly watchlist?: WatchlistService;
  /** Exchange candles (Phase 5); optional so that older tests can build the API without it. */
  readonly candles?: CandleService;
  /** 24h statistics and recent public trades (Phase 5 M3); optional for older tests. */
  readonly marketStats?: MarketStatsService;
  /** Phase 11: the trader's journal. */
  readonly journal?: JournalService;
  /** Phase 12: reference price venues and the price check; optional for older tests. */
  readonly liquidity?: LiquidityAggregator;
  /** Phase 12: reconciliation of the DEMO books (ops only). */
  readonly reconciliation?: ReconciliationService;
  /** Final release: staff roles and actions; feature flags and maintenance. Optional for older tests. */
  readonly admin?: AdminService;
  readonly flags?: FeatureFlags;
  /** Futures simulator (DEMO); optional for older tests. */
  readonly futures?: FuturesService;
  /** Community module (posts, reports, moderation); optional for older tests. */
  readonly community?: CommunityService;
  /** Compliance layer (KYC/AML readiness, consents, staff review); optional for older tests. */
  readonly compliance?: ComplianceBundle;
  /** Final release: what the admin overview shows about the other subsystems. */
  readonly adminStatus?: () => Record<string, unknown>;
  /** Phase 10: request counters and latency histograms (GET /v1/ops/metrics). Optional for older tests. */
  readonly metrics?: Metrics;
  /** Phase 10: scanner / guessing detection. Optional for older tests. */
  readonly securityMonitor?: SecurityMonitor;
  /** Phase 10: gauges of the other subsystems for /v1/ops/metrics (database, WebSocket, market data, process). */
  readonly gauges?: () => MetricSample[];
  /** Phase 10: read-only accounting integrity check (GET /v1/ops/integrity). */
  readonly integrity?: () => IntegrityReport;
  /** Phase 10: throws when the database does not answer; used by /ready. */
  readonly dbPing?: () => void;
  /** Passkeys (WebAuthn): routes in passkey-routes.ts. Optional for older tests. */
  readonly passkeys?: PasskeyService;
  /** LIVE trading (mounted through the mode router); optional for older tests. */
  readonly live?: LiveTradingModule;
  readonly sandboxSpot?: SandboxSpot;
  /** Canonical instrument metadata verified when the loopback Futures lab is configured. */
  readonly sandboxFuturesInstrument?: Readonly<FuturesInstrument>;
}

/** Said with every comparison: other venues' prices are never VeltriX liquidity. */
export const LIQUIDITY_DISCLOSURE =
  'DEMO-заявки VeltriX исполняет только по стакану Bybit со спредом VeltriX. Цены других бирж показаны для сравнения и контроля качества данных: VeltriX на них не торгует и их ликвидностью не располагает.';

/** A 6-digit code from the authenticator app, or a recovery code «abcd-efgh». */
const MFA_CODE_FIELD = { max: 16, pattern: /^(\s*\d{3}\s*\d{3}\s*|\s*[A-Za-z0-9]{4}-[A-Za-z0-9]{4}\s*)$/, hint: 'code must be 6 digits from the authenticator app or a recovery code like abcd-efgh' };

interface Ctx {
  readonly req: IncomingMessage;
  readonly url: URL;
  readonly ip: string;
  readonly params: readonly string[];
  /** Set for routes with `auth: true`. */
  readonly auth: AuthContext;
  body(): Promise<BodyReader>;
}

interface Result {
  readonly status: number;
  readonly body: unknown;
  /** Already-serialized JSON (CoinGecko gateway passthrough). */
  readonly raw?: string;
  readonly headers?: Record<string, string>;
}

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';

interface Route {
  readonly method: Method;
  readonly pattern: RegExp;
  readonly auth: boolean;
  readonly handler: (ctx: Ctx) => Promise<Result> | Result;
}

const FUTURES_ID_RE = /^fut_pos_[A-Za-z0-9-]{1,64}$/;
const ORDER_ID_RE = /^demo_ord_[A-Za-z0-9-]{1,64}$/;
const ID_RE = /^[a-z]{3}_[A-Za-z0-9-]{8,64}$/;
const COIN_ID_RE = /^[a-z0-9][a-z0-9-]{0,99}$/;
const SYMBOL_PARAM_RE = /^[A-Z0-9]{4,20}$/;
const EMAIL_FIELD = { max: 254, hint: 'email must be an e-mail address' } as const;
const PASSWORD_FIELD = { min: 1, max: 128, trim: false } as const;
const SETTING_NAMES: ReadonlyArray<keyof UserSettings> = ['hideBalances', 'confirmOrders', 'notifyOrderFills', 'deviceNotifications', 'notifyMarketMoves'];
const TICKET_CATEGORIES: readonly TicketCategory[] = ['account', 'trading', 'market_data', 'bug', 'other'];

const BASE_HEADERS: Readonly<Record<string, string>> = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
};

async function readJson(req: IncomingMessage, limit: number): Promise<unknown> {
  const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
  if (!contentType.startsWith('application/json')) {
    throw new AppError(ErrorCodes.UNSUPPORTED_MEDIA_TYPE, 'Content-Type must be application/json', 415);
  }
  const declared = Number(req.headers['content-length'] ?? '0');
  if (Number.isFinite(declared) && declared > limit) throw new AppError(ErrorCodes.PAYLOAD_TOO_LARGE, `Body exceeds ${limit} bytes`, 413);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > limit) throw new AppError(ErrorCodes.PAYLOAD_TOO_LARGE, `Body exceeds ${limit} bytes`, 413);
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (text.trim() === '') throw badRequest('Body is empty');
  try {
    return JSON.parse(text);
  } catch {
    throw badRequest('Body is not valid JSON');
  }
}

function alertInput(reader: BodyReader): AlertInput {
  const image = reader.isNull('image') ? undefined : reader.optionalString('image', { max: 500, pattern: /^https:\/\/\S+$/, hint: 'image must be an https URL' });
  return {
    coinId: reader.string('coinId', { max: 100, pattern: COIN_ID_RE, hint: 'coinId must be a CoinGecko coin id' }),
    symbol: reader.string('symbol', { max: 20 }),
    name: reader.string('name', { max: 80 }),
    image: image ?? null,
    currency: reader.optionalString('currency', { max: 5, pattern: /^[a-z]{2,5}$/, hint: 'currency must be a CoinGecko vs_currency like "usd"' }) ?? 'usd',
    condition: reader.oneOf<AlertCondition>('condition', ['above', 'below']),
    targetPrice: reader.has('changePercent') ? Decimal.ZERO : reader.decimal('targetPrice', { positive: true }),
    ...(reader.has('changePercent') ? { changePercent: reader.decimal('changePercent', { positive: true }) } : {}),
  };
}

/**
 * Phase 11: a «change by N %» alert gets its target from the current CoinGecko price (the same source
 * the checker uses): N % above it for "above", N % below for "below". No price → 503, nothing stored.
 */
async function withPercentTarget(input: AlertInput, gateway: CoinGeckoGateway): Promise<AlertInput> {
  if (input.changePercent === undefined) return input;
  if (input.changePercent.gt(Decimal.fromInt(1000)) || (input.condition === 'below' && input.changePercent.gte(Decimal.fromInt(100)))) {
    throw badRequest('changePercent must be above 0 and below 100 for "below" (at most 1000 for "above")');
  }
  let price: Decimal | null = null;
  try {
    const { data } = await gateway.getJson('simple/price', new URLSearchParams({ ids: input.coinId, vs_currencies: input.currency, precision: 'full' }));
    const value = (data as Record<string, Record<string, unknown>> | null)?.[input.coinId]?.[input.currency];
    const text = typeof value === 'number' && value > 0 ? plainDecimalFromNumber(value) : null;
    price = text === null ? null : Decimal.tryParse(text);
  } catch {
    price = null;
  }
  if (price === null || !price.isPositive()) throw new AppError(ErrorCodes.MARKET_DATA_UNAVAILABLE, 'Нет текущей цены монеты: оповещение в процентах сейчас не создать', 503, { coinId: input.coinId });
  const move = price.percentOf(input.changePercent);
  const target = (input.condition === 'above' ? price.add(move) : price.sub(move)).roundToScale(8, 'half-up');
  return { ...input, targetPrice: target, basePrice: price };
}

/** One entry of the real route table (also those mounted from community-routes, compliance-routes and passkey-routes). */
export interface RouteInfo {
  readonly method: string;
  readonly pattern: RegExp;
  readonly auth: boolean;
}

/** The request handler plus a read-only view of the real route table (used by the route-wide security matrix tests). */
export type HttpHandler = ((req: IncomingMessage, res: ServerResponse) => void) & { readonly routes: readonly RouteInfo[] };

/** Builds the request handler for node:http. No framework, no runtime dependencies. */
export function createHttpHandler(options: HttpApiOptions): HttpHandler {
  const { config, clock, logger, hub, accounts, ledger, portfolio, notifications, alerts, gateway, ai, support, audit, watchlist } = options;
  const { sandboxFuturesInstrument } = options;
  const requireJournal = () => requireJournalOf(options.journal);
  const requireSandboxSpot = () => {
    if (options.sandboxSpot === undefined) {
      throw new AppError(ErrorCodes.FEATURE_DISABLED, 'Independent spot market data is closed', 503, { reason: INDEPENDENT_ENGINE_DISABLED });
    }
    return options.sandboxSpot;
  };
  const requireSpotMarket = (symbol: string | undefined) => {
    const spot = requireSandboxSpot();
    spot.getSettlement(symbol ?? '');
    return spot;
  };
  /** The futures simulator behind its admin flag: off answers 403 FEATURE_DISABLED (same shape as the AI flag). */
  const requireFutures = (reduceOnly = false): FuturesService => {
    if (options.futures === undefined) throw new AppError(ErrorCodes.NOT_FOUND, 'Not found', 404);
    // Off blocks opening only: nobody is locked into a position (reading, history and closing stay open).
    if (!reduceOnly && options.flags?.isOn('futures') === false) throw new AppError(ErrorCodes.FEATURE_DISABLED, 'Симулятор фьючерсов временно отключён администратором', 403);
    return options.futures;
  };
  const now = () => clock.now();
  const ipLimiter = new RateLimiter({ ...config.api.rateLimit, maxKeys: 50_000, now });
  const orderLimiter = new RateLimiter({ ...config.api.orderRateLimit, maxKeys: 50_000, now });
  const throttleSpotWrite = (userId: string): void => {
    const decision = orderLimiter.take(`user:${userId}`);
    if (!decision.allowed) throw new AppError(ErrorCodes.RATE_LIMITED, 'Too many orders, slow down', 429, { retryAfterMs: decision.retryAfterMs });
  };
  const portfolioLimiter = new RateLimiter({ capacity: 3, refillPerSec: 1 / 10, maxKeys: 50_000, now });
  const accountingLimiter = new RateLimiter({ capacity: 3, refillPerSec: 1 / 10, maxKeys: 50_000, now });
  const authLimiter = new RateLimiter({ capacity: config.auth.rateLimit.capacity, refillPerSec: config.auth.rateLimit.perMinute / 60, maxKeys: 50_000, now });
  const cors = new Set(config.api.corsAllowedOrigins);

  /** RFC 9110: the auth scheme is case-insensitive ("Bearer", "bearer"). */
  const bearer = (req: IncomingMessage): string | null => {
    const header = req.headers.authorization;
    const match = typeof header === 'string' ? /^bearer[ ]+(\S+)$/i.exec(header) : null;
    return match?.[1] ?? null;
  };
  /**
   * Website sessions (Phase 6). A request is from the website when it carries
   * `x-veltrix-client: VeltriX web`. Only such requests may authenticate with the session cookie:
   * a cross-site page can not add that header without a CORS preflight (refused unless allow-listed),
   * and the cookie itself is SameSite=Strict — two independent CSRF defences.
   */
  const SESSION_COOKIE = 'vx_session';
  /** What the website receives instead of the token: it never sees the secret. */
  const COOKIE_MARKER = 'cookie';
  const isWeb = (req: IncomingMessage): boolean => /^VeltriX web\b/.test(String(req.headers['x-veltrix-client'] ?? ''));
  const sessionCookie = (req: IncomingMessage): string | null => {
    const header = req.headers.cookie;
    if (typeof header !== 'string') return null;
    for (const part of header.split(';')) {
      const [name, ...rest] = part.trim().split('=');
      if (name === SESSION_COOKIE) return rest.join('=') || null;
    }
    return null;
  };
  const cookieHeader = (token: string | null): string =>
    [
      `${SESSION_COOKIE}=${token ?? ''}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Strict',
      ...(config.auth.webCookieSecure ? ['Secure'] : []),
      `Max-Age=${token === null ? 0 : Math.floor(config.auth.sessionTtlMs / 1000)}`,
    ].join('; ');
  /** Login/registration result: mobile apps get the token; the website gets it as a cookie. */
  const sessionResult = <T extends { session: { token: string } }>(req: IncomingMessage, result: T, status = 200): Result => {
    if (!isWeb(req)) return ok(result, status);
    return { status, body: { ok: true, data: { ...result, session: { ...result.session, token: COOKIE_MARKER } } }, headers: { 'set-cookie': cookieHeader(result.session.token), 'cache-control': 'no-store' } };
  };
  const signedOut = (req: IncomingMessage, data: unknown): Result => (isWeb(req) ? { ...ok(data), headers: { 'set-cookie': cookieHeader(null) } } : ok(data));
  const unauthorized = () => new AppError(ErrorCodes.UNAUTHORIZED, 'Missing, invalid or expired session', 401);

  function pairParam(url: URL): PairRuntime {
    const symbol = url.searchParams.get('symbol');
    if (symbol === null || symbol === '') return hub.defaultPair;
    const pair = SYMBOL_PARAM_RE.test(symbol) ? hub.get(symbol) : undefined;
    if (pair === undefined) throw new AppError(ErrorCodes.UNKNOWN_SYMBOL, `Unknown symbol. Available: ${hub.symbols().join(', ')}`, 400, { symbols: hub.symbols() });
    return pair;
  }

  function requireJournalOf(journal: JournalService | undefined): JournalService {
  if (journal === undefined) throw new AppError(ErrorCodes.NOT_FOUND, 'Not found', 404);
  return journal;
}

function symbolFilter(url: URL): string | null {
    const symbol = url.searchParams.get('symbol');
    if (symbol === null || symbol === '') return null;
    if (hub.get(symbol) === undefined) throw new AppError(ErrorCodes.UNKNOWN_SYMBOL, 'Unknown symbol', 400, { symbols: hub.symbols() });
    return symbol;
  }

  function throttleAuth(ip: string): void {
    const decision = authLimiter.take(`ip:${ip}`);
    if (!decision.allowed) throw new AppError(ErrorCodes.RATE_LIMITED, 'Too many attempts from this address, slow down', 429, { retryAfterMs: decision.retryAfterMs });
  }

  function requireWatchlist(): WatchlistService {
    if (watchlist === undefined) throw new AppError(ErrorCodes.NOT_FOUND, 'Not found', 404);
    return watchlist;
  }

  function coinParam(params: readonly string[]): string {
    let id: string;
    try {
      id = decodeURIComponent(params[0] ?? '');
    } catch {
      throw badRequest('coinId is not a valid path segment');
    }
    return id;
  }

  /**
   * Operator endpoints (constant-time compares). Two roles (Phase 10):
   *  - OPS_TOKEN: full access, including routes that spend money (the AI probe);
   *  - OPS_READONLY_TOKEN: reading only (metrics, audit, health), meant for dashboards and alerting.
   * Without any token the endpoints do not exist; a route that needs `write` does not exist either
   * unless OPS_TOKEN is set. A read-only token on a `write` route is refused with 403.
   */
  function requireOps(req: IncomingMessage, ip: string, access: 'read' | 'write' = 'read', quiet = false): void {
    const fullToken = config.ops.token;
    const readToken = config.ops.readOnlyToken;
    if (fullToken === undefined && readToken === undefined) throw new AppError(ErrorCodes.NOT_FOUND, 'Not found', 404);
    if (access === 'write' && fullToken === undefined) throw new AppError(ErrorCodes.NOT_FOUND, 'Not found', 404);
    throttleAuth(ip);
    const given = Buffer.from(bearer(req) ?? '', 'utf8');
    const matches = (expected: string | undefined): boolean => {
      if (expected === undefined) return false;
      const wanted = Buffer.from(expected, 'utf8');
      return given.length === wanted.length && timingSafeEqual(given, wanted);
    };
    // Both are always evaluated: the time does not show which token was close.
    const isFull = matches(fullToken);
    const isRead = matches(readToken);
    if (!isFull && !isRead) {
      audit?.record('ops.denied', { ip });
      throw unauthorized();
    }
    if (access === 'write' && !isFull) {
      audit?.record('ops.denied', { ip, details: { reason: 'read_only_token' } });
      throw new AppError(ErrorCodes.UNAUTHORIZED, 'This token is read-only', 403);
    }
    // A monitoring system scrapes every few seconds: those reads are counted in the metrics, not in the audit trail.
    if (!quiet) audit?.record('ops.access', { ip, details: { path: 'ops', role: isFull ? 'full' : 'read' } });
  }

  function idParam(params: readonly string[], prefix: string): string {
    const id = params[0] ?? '';
    if (!ID_RE.test(id) || !id.startsWith(`${prefix}_`)) throw new AppError(ErrorCodes.NOT_FOUND, 'Not found', 404);
    return id;
  }

  const ok = (data: unknown, status = 200): Result => ({ status, body: { ok: true, data } });
  const demoOk = (data: unknown, status = 200): Result => ({ status, body: { ok: true, mode: 'DEMO', data } });
  const client = (req: IncomingMessage): string => String(req.headers['x-veltrix-client'] ?? req.headers['user-agent'] ?? 'unknown').replace(/[^\x20-\x7E]/g, '');
  const features = () => {
    const status = ai.status(null);
    const supportStatus = support.status(status.support.available);
    const flag = (key: FlagKey) => options.flags?.isOn(key) ?? true;
    return {
      aiAssistant: status.assistant.available && flag('ai'),
      aiSupport: status.support.available && flag('ai'),
      supportTickets: supportStatus.ticketsEnabled,
      supportEmail: supportStatus.email,
      maintenance: options.flags?.isOn('maintenance') ?? false,
      registration: flag('registration'),
      community: flag('community'),
      futures: flag('futures'),
    };
  };

  /** Final release: maintenance mode refuses actions that create something new; reading and cancelling work. */
  const notInMaintenance = (): void => {
    if (options.flags?.isOn('maintenance') === true) throw new AppError(ErrorCodes.MAINTENANCE, 'Идут технические работы: новые заявки, сброс счёта и регистрация временно недоступны. Просмотр и отмена заявок работают.', 503);
  };

  /** Final release: the gate of every staff request (role + permission + two-factor sign-in). */
  const staff = (auth: AuthContext, permission: Permission, ip: string | null) => {
    const admin = options.admin;
    if (admin === undefined) throw new AppError(ErrorCodes.NOT_FOUND, 'Not found', 404);
    admin.require(auth.userId, permission, ip, accounts.mfaService?.enabledFor(auth.userId) ?? false, accounts.sessionSecondFactor(auth.sessionId, auth.userId) !== null);
    return admin;
  };
  /** Critical staff actions: the password again (with the re-check lockout). */
  const confirmStaff = async (userId: string, password: string, ip: string | null) => {
    await accounts.confirmPassword(userId, password, ip);
  };
  const userParam = (params: readonly string[]) => idParam(params, 'usr');

  const requireMfa = () => {
    const mfa = accounts.mfaService;
    if (mfa === null) throw new AppError(ErrorCodes.NOT_FOUND, 'Not found', 404);
    return mfa;
  };

  /** Phase 12: with LIQUIDITY_GUARD=block a new order waits while the execution price disagrees with the other venues. */
  const priceCheck = (symbol: string | null, userId: string): void => {
    const pair = symbol ?? hub.defaultPair.symbol;
    const reason = options.liquidity?.blockReason(pair) ?? null;
    if (reason === null) return;
    audit?.record('liquidity.order_blocked', { userId, details: { symbol: pair } });
    throw new AppError(ErrorCodes.PRICE_CHECK_FAILED, reason, 503, { symbol: pair });
  };

  const routes: Route[] = [
    // ---------------------------------------------------------------- service
    { method: 'GET', pattern: /^\/health$/, auth: false, handler: () => ok({ status: 'ok', serverTime: now() }) },
    {
      method: 'GET',
      pattern: /^\/ready$/,
      auth: false,
      handler: () => {
        // The database is checked first: without it nothing works, whatever the markets say.
        try {
          options.dbPing?.();
        } catch (error) {
          logger.error('Readiness: the database does not answer', { error });
          throw new AppError(ErrorCodes.INTERNAL_ERROR, 'Database is not available', 503, { database: 'down' });
        }
        const statuses = hub.pairs.map((p) => ({ symbol: p.symbol, status: p.market.getState().status }));
        if (statuses.some((s) => s.status !== 'live')) throw new AppError(ErrorCodes.MARKET_DATA_UNAVAILABLE, 'Market data is not live for every pair', 503, { markets: statuses });
        return ok({ status: 'ready', database: 'ok', markets: statuses, serverTime: now() });
      },
    },
    { method: 'GET', pattern: /^\/v1\/config$/, auth: false, handler: () => ok(toPublicConfig(config, hub.pairs, features(), now())) },

    {
      method: 'GET',
      pattern: /^\/v1\/exchange\/availability$/,
      auth: false,
      handler: () => {
        const closed = { state: 'CLOSED', reason: INDEPENDENT_ENGINE_DISABLED };
        const spot = options.sandboxSpot === undefined ? closed
          : options.flags?.isOn('maintenance') ? { state: 'CLOSED', reason: ErrorCodes.MAINTENANCE }
            : options.sandboxSpot.tradingOpen() ? { state: 'AVAILABLE', reason: null }
              : { state: 'CLOSED', reason: ErrorCodes.UPSTREAM_UNAVAILABLE };
        return ok({
          version: 1,
          ...(sandboxFuturesInstrument ? { futuresInstrumentsAvailable: true } : {}),
          capabilities: {
            spot, futures: closed, funding: closed, deposits: closed, withdrawals: closed, transfers: closed,
          },
        });
      },
    },
    ...(sandboxFuturesInstrument ? [{
      method: 'GET',
      pattern: /^\/v1\/exchange\/futures\/instruments$/,
      auth: true,
      handler: () => {
        const { symbol, tickSize, lotSize, minPrice, maxPrice, leverage, feePercent, quoteScale } = sandboxFuturesInstrument;
        return ok({ version: 1, mode: 'SANDBOX', items: [{ symbol, tickSize, lotSize, minPrice, maxPrice, leverage, feePercent, quoteScale }] });
      },
    }] satisfies Route[] : []),
    {
      method: 'GET',
      pattern: /^\/v1\/exchange\/markets$/,
      auth: false,
      handler: () => ok({ items: requireSandboxSpot().markets() }),
    },
    {
      method: 'GET',
      pattern: /^\/v1\/exchange\/markets\/([^/]+)\/book$/,
      auth: false,
      handler: ({ params }) => ok(requireSpotMarket(params[0]).getSettlement(params[0] ?? '').snapshot()),
    },
    {
      method: 'GET',
      pattern: /^\/v1\/exchange\/markets\/([^/]+)\/trades$/,
      auth: false,
      handler: ({ params, url }) => {
        const symbol = params[0] ?? '';
        const spot = requireSpotMarket(symbol);
        const before = url.searchParams.get('before');
        if (before !== null && !isSpotSequence(before)) throw badRequest('before must be a trade cursor returned by the previous page');
        return ok(spot.trades(symbol, before, intParam(url, 'limit', 50, 1, 200)));
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/exchange\/markets\/([^/]+)\/candles$/,
      auth: false,
      handler: ({ params, url }) => {
        const symbol = params[0] ?? '';
        const spot = requireSpotMarket(symbol);
        const interval = (url.searchParams.get('interval') ?? '1m') as CandleInterval;
        if (!CANDLE_INTERVALS.includes(interval)) throw badRequest(`interval must be one of ${CANDLE_INTERVALS.join(', ')}`);
        const step = intervalMs(interval);
        const endOfCurrent = spotCandleStart(now(), interval) + step;
        const before = cursorParam(url);
        if (before !== null && (before <= 0 || before > endOfCurrent || spotCandleStart(before, interval) !== before)) {
          throw badRequest('before must be a UTC candle boundary at or before the end of the current interval');
        }
        const until = before ?? endOfCurrent;
        const from = Math.max(0, until - step * intParam(url, 'limit', 120, 1, 200));
        return ok(spot.candles(symbol, interval, from, until));
      },
    },
    ...(options.sandboxSpot ? [
      {
        method: 'GET',
        pattern: /^\/v1\/exchange\/accounts$/,
        auth: true,
        handler: ({ auth }) => ok(requireSandboxSpot().balances(auth.userId)),
      },
      {
        method: 'GET',
        pattern: /^\/v1\/exchange\/spot\/account-view$/,
        auth: true,
        handler: ({ auth, url }) => ok(requireSandboxSpot().accountView(auth.userId, intParam(url, 'limit', 5, 1, 200))),
      },
      {
        method: 'GET',
        pattern: /^\/v1\/exchange\/spot\/portfolio-history$/,
        auth: true,
        handler: ({ auth }) => ok(requireSandboxSpot().portfolioHistory(auth.userId)),
      },
      {
        method: 'POST',
        pattern: /^\/v1\/exchange\/spot\/portfolio-history$/,
        auth: true,
        handler: async ({ auth, body }) => {
          const decision = portfolioLimiter.take(`user:${auth.userId}`);
          if (!decision.allowed) throw new AppError(ErrorCodes.RATE_LIMITED, 'Too many portfolio captures', 429, { retryAfterMs: decision.retryAfterMs });
          const reader = await body();
          reader.finish();
          notInMaintenance();
          return ok(requireSandboxSpot().capturePortfolioSnapshot(auth.userId));
        },
      },
      {
        method: 'PATCH',
        pattern: /^\/v1\/exchange\/spot\/portfolio-history\/auto$/,
        auth: true,
        handler: async ({ auth, body }) => {
          const reader = await body();
          const enabled = reader.optionalBoolean('enabled');
          reader.finish();
          if (enabled === undefined) throw badRequest('enabled is required');
          if (enabled) notInMaintenance();
          return ok(requireSandboxSpot().setPortfolioAutoCapture(auth.userId, enabled));
        },
      },
      {
        method: 'GET',
        pattern: /^\/v1\/exchange\/spot\/accounting-evidence$/,
        auth: true,
        handler: ({ auth, url }) => {
          const symbols = url.searchParams.getAll('symbol');
          if (symbols.length !== 1 || url.searchParams.size !== 1 || !/^[A-Z0-9]{2,24}$/.test(symbols[0] ?? '')) {
            throw badRequest('Exactly one configured symbol is required');
          }
          const symbol = symbols[0]!;
          const spot = requireSpotMarket(symbol);
          const decision = accountingLimiter.take(`user:${auth.userId}`);
          if (!decision.allowed) throw new AppError(ErrorCodes.RATE_LIMITED, 'Too many accounting reads', 429, { retryAfterMs: decision.retryAfterMs });
          if (accounts.getSettings(auth.userId).hideBalances) return ok({ kind: 'unavailable', reason: 'HIDDEN_BALANCES' });
          return ok(spot.accountingEvidence(auth.userId, symbol));
        },
      },
      {
        method: 'GET',
        pattern: /^\/v1\/exchange\/spot\/executions$/,
        auth: true,
        handler: ({ auth, url }) => {
          const before = url.searchParams.get('before');
          if (before !== null && !isSpotSequence(before)) throw badRequest('before must be an execution cursor returned by the previous page');
          const symbol = url.searchParams.get('symbol');
          const side = url.searchParams.get('side');
          const role = url.searchParams.get('role');
          if (symbol !== null && !/^[A-Z0-9]{2,24}$/.test(symbol)) throw badRequest('Invalid execution symbol');
          if (side !== null && side !== 'BUY' && side !== 'SELL') throw badRequest('Invalid execution side');
          if (role !== null && role !== 'maker' && role !== 'taker') throw badRequest('Invalid execution role');
          return ok(requireSandboxSpot().executions(auth.userId, before, intParam(url, 'limit', 50, 1, 200), {
            ...(symbol !== null ? { symbol } : {}), ...(side !== null ? { side } : {}), ...(role !== null ? { role } : {}),
          }));
        },
      },
      {
        method: 'GET',
        pattern: /^\/v1\/exchange\/spot\/orders$/,
        auth: true,
        handler: ({ auth, url }) => {
          const before = url.searchParams.get('before');
          if (before !== null && !isSpotSequence(before)) throw badRequest('before must be an order cursor returned by the previous page');
          const status = url.searchParams.get('status');
          if (status !== null && !isSpotOrderStatus(status)) throw badRequest('Unknown spot order status');
          return ok(requireSandboxSpot().orders(auth.userId, before, intParam(url, 'limit', 50, 1, 200), status));
        },
      },
      {
        method: 'GET',
        pattern: /^\/v1\/exchange\/spot\/orders\/([^/]+)$/,
        auth: true,
        handler: ({ auth, params }) => ok(requireSandboxSpot().getOrder(auth.userId, params[0] ?? '')),
      },
      {
        method: 'POST',
        pattern: /^\/v1\/exchange\/spot\/orders$/,
        auth: true,
        handler: async ({ auth, body }) => {
          throttleSpotWrite(auth.userId);
          const reader = await body();
          const key = reader.string('clientRequestId', SPOT_REQUEST_ID);
          const symbol = reader.string('symbol', { min: 2, max: 24, pattern: /^[A-Z0-9]+$/, trim: false });
          reader.oneOf('type', ['LIMIT']);
          const side = reader.oneOf('side', ['BUY', 'SELL']);
          const tif = reader.oneOf('timeInForce', ['GTC', 'IOC', 'FOK', 'POST_ONLY']);
          const limitPrice = reader.decimal('limitPrice', { positive: true }).toString();
          const quantity = reader.decimal('quantity', { positive: true }).toString();
          reader.finish();
          notInMaintenance();
          const receipt = requireSandboxSpot().enqueue(auth.userId, key, { kind: 'place', symbol, side, tif, limitPrice, quantity });
          return ok(receipt, receipt.state === 'PENDING' ? 202 : 200);
        },
      },
      {
        method: 'POST',
        pattern: /^\/v1\/exchange\/spot\/orders\/([^/]+)\/cancel$/,
        auth: true,
        handler: async ({ auth, body, params }) => {
          throttleSpotWrite(auth.userId);
          const orderId = params[0] ?? '';
          if (!isSpotSequence(orderId)) throw new AppError(ErrorCodes.NOT_FOUND, 'Order not found', 404);
          const reader = await body();
          const key = reader.string('clientRequestId', SPOT_REQUEST_ID);
          reader.finish();
          const spot = requireSandboxSpot();
          const receipt = spot.enqueue(auth.userId, key, { kind: 'cancel', symbol: spot.cancelSymbol(auth.userId, orderId, key), orderId });
          return ok(receipt, receipt.state === 'PENDING' ? 202 : 200);
        },
      },
      {
        method: 'GET',
        pattern: /^\/v1\/exchange\/spot\/commands\/([^/]+)$/,
        auth: true,
        handler: ({ auth, params }) => ok(requireSandboxSpot().getCommand(auth.userId, params[0] ?? '')),
      },
    ] satisfies Route[] : []),

    // ---------------------------------------------------------------- market data (public)
    {
      method: 'GET',
      pattern: /^\/v1\/market\/intelligence$/,
      auth: false,
      handler: async () => {
        const { candles, marketStats } = options;
        if (candles === undefined || marketStats === undefined) throw new AppError(ErrorCodes.MARKET_DATA_UNAVAILABLE, 'Market statistics are not available on this server', 503);
        return ok(await loadIntelligence(hub.symbols(), { source: config.markets.dataMode === 'simulated' ? 'simulated' : 'bybit', candles: (s) => candles.get(s, '1h'), ticker: (s) => marketStats.ticker(s) }, now()));
      },
    },
    {
      // Phase 12: where the price comes from. The execution feed first, then the reference venues.
      method: 'GET',
      pattern: /^\/v1\/market\/liquidity$/,
      auth: false,
      handler: ({ url }) => {
        const { liquidity } = options;
        const symbol = url.searchParams.get('symbol');
        if (symbol !== null && hub.get(symbol) === undefined) throw new AppError(ErrorCodes.INVALID_REQUEST, 'Unknown symbol', 400);
        const pairs = liquidity === undefined || !liquidity.enabled ? [] : symbol === null ? liquidity.views() : [liquidity.view(symbol)].filter((v) => v !== null);
        return ok({ enabled: liquidity?.enabled ?? false, pairs, disclosure: LIQUIDITY_DISCLOSURE, serverTime: now() });
      },
    },
    { method: 'GET', pattern: /^\/v1\/market\/status$/, auth: false, handler: ({ url }) => ok(toStatusView(pairParam(url).market.getState(), config.market.staleAfterMs, now())) },
    {
      method: 'GET',
      pattern: /^\/v1\/market\/quote$/,
      auth: false,
      handler: ({ url }) => {
        const pair = pairParam(url);
        const result = pair.quotes.getQuote();
        if (!result.ok) throw new AppError(ErrorCodes.QUOTE_UNAVAILABLE, result.message, 503, { reason: result.reason, symbol: pair.symbol, market: pair.market.getState().status });
        return ok(toQuoteView(result.quote, pair.symbol));
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/market\/quotes$/,
      auth: false,
      handler: () =>
        ok({
          quotes: hub.pairs.map((pair) => {
            const result = pair.quotes.getQuote();
            return result.ok
              ? { symbol: pair.symbol, quote: toQuoteView(result.quote, pair.symbol), unavailable: null }
              : { symbol: pair.symbol, quote: null, unavailable: { reason: result.reason, market: pair.market.getState().status } };
          }),
          serverTime: now(),
        }),
    },
    {
      method: 'GET',
      pattern: /^\/v1\/market\/orderbook$/,
      auth: false,
      handler: ({ url }) => {
        const pair = pairParam(url);
        const depth = intParam(url, 'depth', Math.min(20, config.market.depth), 1, config.market.depth);
        const view = pair.quotes.getBookView(depth);
        if (!view.ok) throw new AppError(ErrorCodes.QUOTE_UNAVAILABLE, view.message, 503, { reason: view.reason, symbol: pair.symbol, market: pair.market.getState().status });
        return ok(toBookView(view, pair.symbol, depth, now()));
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/market\/candles$/,
      auth: false,
      handler: async ({ url }) => {
        const pair = pairParam(url);
        const raw = url.searchParams.get('interval') ?? '1h';
        if (!(CANDLE_INTERVALS as readonly string[]).includes(raw)) throw badRequest(`interval must be one of ${CANDLE_INTERVALS.join(', ')}`);
        if (options.candles === undefined) throw new AppError(ErrorCodes.MARKET_DATA_UNAVAILABLE, 'Свечи сейчас недоступны.', 503);
        return ok(await options.candles.get(pair.symbol, raw as CandleInterval));
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/market\/ticker$/,
      auth: false,
      handler: async ({ url }) => {
        const pair = pairParam(url);
        if (options.marketStats === undefined) throw new AppError(ErrorCodes.MARKET_DATA_UNAVAILABLE, 'Статистика недоступна.', 503);
        return ok(await options.marketStats.ticker(pair.symbol));
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/market\/trades$/,
      auth: false,
      handler: async ({ url }) => {
        const pair = pairParam(url);
        if (options.marketStats === undefined) throw new AppError(ErrorCodes.MARKET_DATA_UNAVAILABLE, 'Лента сделок недоступна.', 503);
        return ok(await options.marketStats.recentTrades(pair.symbol));
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/cg\/([a-z0-9/_-]{1,200})$/,
      auth: false,
      handler: async ({ params, url }) => {
        const result = await gateway.get(params[0] ?? '', url.searchParams);
        return {
          status: 200,
          body: null,
          raw: result.body,
          headers: { 'x-veltrix-source': 'coingecko', 'x-veltrix-cache': result.cache, 'x-veltrix-fetched-at': String(result.fetchedAt), 'x-veltrix-age-ms': String(result.ageMs) },
        };
      },
    },

    // ---------------------------------------------------------------- accounts
    {
      method: 'POST',
      pattern: /^\/v1\/auth\/register$/,
      auth: false,
      handler: async ({ req, ip, body }) => {
        throttleAuth(ip);
        notInMaintenance();
        if (options.flags?.isOn('registration') === false) throw new AppError(ErrorCodes.FEATURE_DISABLED, 'Регистрация новых аккаунтов временно закрыта', 403);
        const reader = await body();
        const email = reader.string('email', EMAIL_FIELD);
        const password = reader.string('password', PASSWORD_FIELD);
        const displayName = reader.optionalString('displayName', { max: 40 });
        reader.finish();
        return sessionResult(req, await accounts.register({ email, password, displayName }, client(req), ip), 201);
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/auth\/login$/,
      auth: false,
      handler: async ({ req, ip, body }) => {
        throttleAuth(ip);
        const reader = await body();
        const email = reader.string('email', EMAIL_FIELD);
        const password = reader.string('password', PASSWORD_FIELD);
        reader.finish();
        return sessionResult(req, await accounts.login({ email, password }, client(req), ip));
      },
    },
    {
      // Final release: the second step of a sign-in with two-factor protection.
      method: 'POST',
      pattern: /^\/v1\/auth\/mfa$/,
      auth: false,
      handler: async ({ req, ip, body }) => {
        throttleAuth(ip);
        const reader = await body();
        const challenge = reader.string('challenge', { max: 80, pattern: /^vxm_[A-Za-z0-9_-]{20,60}$/, hint: 'challenge from the MFA_REQUIRED answer' });
        const code = reader.string('code', MFA_CODE_FIELD);
        reader.finish();
        return sessionResult(req, accounts.completeMfaLogin(challenge, code, ip));
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/auth\/logout$/,
      auth: true,
      handler: ({ req, auth, ip }) => {
        accounts.logout(auth.sessionId, auth.userId, ip);
        return signedOut(req, { loggedOut: true });
      },
    },
    { method: 'POST', pattern: /^\/v1\/auth\/logout-all$/, auth: true, handler: ({ req, auth, ip }) => signedOut(req, { revokedSessions: accounts.logoutAll(auth.userId, ip) }) },
    { method: 'GET', pattern: /^\/v1\/auth\/email$/, auth: true, handler: ({ auth }) => ok(accounts.verificationStatus(auth.userId)) },
    {
      method: 'POST',
      pattern: /^\/v1\/auth\/email\/verify$/,
      auth: true,
      handler: async ({ auth, ip, body }) => {
        throttleAuth(ip);
        const reader = await body();
        const code = reader.string('code', { max: 16, pattern: /^[0-9 -]{6,16}$/, hint: 'code must be the 6 digits from the e-mail' });
        reader.finish();
        return ok(accounts.verifyEmail(auth.userId, code, ip));
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/auth\/email\/resend$/,
      auth: true,
      handler: async ({ auth, ip }) => {
        throttleAuth(ip);
        return ok(await accounts.resendVerification(auth.userId, ip));
      },
    },
    { method: 'GET', pattern: /^\/v1\/me$/, auth: true, handler: ({ auth }) => ok({ user: accounts.getUser(auth.userId), settings: accounts.getSettings(auth.userId), roles: options.admin?.rolesOf(auth.userId) ?? [] }) },
    {
      method: 'PATCH',
      pattern: /^\/v1\/me$/,
      auth: true,
      handler: async ({ auth, body }) => {
        const reader = await body();
        const displayName = reader.string('displayName', { max: 40 });
        reader.finish();
        return ok({ user: accounts.updateProfile(auth.userId, { displayName }) });
      },
    },
    {
      method: 'PATCH',
      pattern: /^\/v1\/me\/settings$/,
      auth: true,
      handler: async ({ auth, body }) => {
        const reader = await body();
        const patch: Partial<UserSettings> = {};
        for (const name of SETTING_NAMES) {
          const value = reader.optionalBoolean(name);
          if (value !== undefined) patch[name] = value;
        }
        reader.finish();
        if (Object.keys(patch).length === 0) throw badRequest(`Send at least one of: ${SETTING_NAMES.join(', ')}`);
        return ok({ settings: accounts.updateSettings(auth.userId, patch) });
      },
    },
    { method: 'GET', pattern: /^\/v1\/me\/mfa$/, auth: true, handler: ({ auth }) => ok(requireMfa().status(auth.userId)) },
    {
      method: 'POST',
      pattern: /^\/v1\/me\/mfa\/setup$/,
      auth: true,
      handler: async ({ auth, ip, body }) => {
        const reader = await body();
        const password = reader.string('password', PASSWORD_FIELD);
        reader.finish();
        const mfa = requireMfa();
        const { email } = await accounts.confirmPassword(auth.userId, password, ip);
        return ok(mfa.setup(auth.userId, email));
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/me\/mfa\/enable$/,
      auth: true,
      handler: async ({ auth, ip, body }) => {
        const reader = await body();
        const code = reader.string('code', MFA_CODE_FIELD);
        reader.finish();
        const enabled = requireMfa().enable(auth.userId, code, ip);
        // A session stolen before the second factor was switched on must not outlive the change.
        accounts.revokeOtherSessions(auth, ip);
        return ok(enabled);
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/me\/mfa\/disable$/,
      auth: true,
      handler: async ({ auth, ip, body }) => {
        const reader = await body();
        const password = reader.string('password', PASSWORD_FIELD);
        const code = reader.string('code', MFA_CODE_FIELD);
        reader.finish();
        const mfa = requireMfa();
        await accounts.confirmPassword(auth.userId, password, ip);
        mfa.disable(auth.userId, code, ip);
        accounts.revokeOtherSessions(auth, ip);
        return ok(mfa.status(auth.userId));
      },
    },
    { method: 'GET', pattern: /^\/v1\/me\/sessions$/, auth: true, handler: ({ auth }) => ok({ sessions: accounts.listSessions(auth) }) },
    {
      method: 'DELETE',
      pattern: /^\/v1\/me\/sessions\/([^/]+)$/,
      auth: true,
      handler: ({ req, auth, ip, params }) => {
        const id = idParam(params, 'ses');
        accounts.revokeSession(auth, id, ip);
        // Ending the session this request runs on is a sign-out: the website's cookie is cleared too.
        return id === auth.sessionId ? signedOut(req, { revoked: true, current: true }) : ok({ revoked: true, current: false });
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/me\/password$/,
      auth: true,
      handler: async ({ auth, ip, body }) => {
        throttleAuth(ip);
        const reader = await body();
        const currentPassword = reader.string('currentPassword', PASSWORD_FIELD);
        const newPassword = reader.string('newPassword', PASSWORD_FIELD);
        reader.finish();
        await accounts.changePassword(auth, currentPassword, newPassword, ip);
        return ok({ changed: true, otherSessionsRevoked: true });
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/me\/delete$/,
      auth: true,
      handler: async ({ req, auth, ip, body }) => {
        throttleAuth(ip);
        const reader = await body();
        const password = reader.string('password', PASSWORD_FIELD);
        reader.finish();
        await accounts.deleteAccount(auth.userId, password, ip);
        return signedOut(req, { deleted: true });
      },
    },

    // ---------------------------------------------------------------- DEMO trading and portfolio
    { method: 'GET', pattern: /^\/v1\/demo\/account$/, auth: true, handler: ({ auth }) => demoOk(ledger.getAccount(auth.userId)) },
    {
      method: 'POST',
      pattern: /^\/v1\/demo\/account\/reset$/,
      auth: true,
      handler: ({ auth, ip }) => {
        notInMaintenance();
        const account = ledger.resetAccount(auth.userId);
        audit?.record('demo.account_reset', { userId: auth.userId, ip });
        return demoOk(account);
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/demo\/orders$/,
      auth: true,
      handler: async ({ auth, req, ip }) => {
        const decision = orderLimiter.take(`user:${auth.userId}`);
        if (!decision.allowed) throw new AppError(ErrorCodes.RATE_LIMITED, 'Too many orders, slow down', 429, { retryAfterMs: decision.retryAfterMs });
        notInMaintenance();
        const input = parsePlaceOrder(await readJson(req, config.api.bodyLimitBytes));
        priceCheck(input.symbol, auth.userId);
        const outcome = ledger.placeOrder(auth.userId, input);
        // A replay (same clientOrderId) is not a new action. Quantities are plain decimal strings: safe for the trail.
        if (!outcome.replayed) {
          audit?.record('trade.order_placed', {
            userId: auth.userId,
            ip,
            details: { orderId: outcome.order.orderId, symbol: outcome.order.symbol, side: outcome.order.side, type: outcome.order.type, status: outcome.order.status, quantity: outcome.order.requestedQuantity },
          });
        }
        return demoOk(outcome, outcome.replayed ? 200 : 201);
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/demo\/orders\/oco$/,
      auth: true,
      handler: async ({ auth, req }) => {
        const decision = orderLimiter.take(`user:${auth.userId}`);
        if (!decision.allowed) throw new AppError(ErrorCodes.RATE_LIMITED, 'Too many orders, slow down', 429, { retryAfterMs: decision.retryAfterMs });
        notInMaintenance();
        const oco = parsePlaceOco(await readJson(req, config.api.bodyLimitBytes));
        priceCheck(oco.symbol, auth.userId);
        const outcome = ledger.placeOcoOrder(auth.userId, oco);
        return demoOk(outcome, outcome.replayed ? 200 : 201);
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/demo\/orders$/,
      auth: true,
      handler: ({ auth, url }) => {
        const open = url.searchParams.get('open');
        if (open !== null && open !== 'true') throw badRequest('open must be "true" or omitted');
        // Open limit orders: all of them (at most DEMO_MAX_OPEN_ORDERS), oldest first, no paging.
        if (open === 'true') return demoOk({ items: ledger.openOrders(auth.userId, symbolFilter(url)), nextCursor: null });
        return demoOk(ledger.listOrders(auth.userId, { limit: intParam(url, 'limit', 50, 1, 200), before: cursorParam(url), symbol: symbolFilter(url) }));
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/demo\/orders\/([^/]+)\/cancel$/,
      auth: true,
      handler: ({ auth, params, ip }) => {
        const decision = orderLimiter.take(`user:${auth.userId}`);
        if (!decision.allowed) throw new AppError(ErrorCodes.RATE_LIMITED, 'Too many orders, slow down', 429, { retryAfterMs: decision.retryAfterMs });
        const orderId = params[0] ?? '';
        if (!ORDER_ID_RE.test(orderId)) throw new AppError(ErrorCodes.NOT_FOUND, 'Order not found', 404);
        const outcome = ledger.cancelOrder(auth.userId, orderId);
        audit?.record('trade.order_cancelled', { userId: auth.userId, ip, details: { orderId, symbol: outcome.order.symbol } });
        return demoOk(outcome);
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/demo\/orders\/([^/]+)$/,
      auth: true,
      handler: ({ auth, params }) => {
        const orderId = params[0] ?? '';
        const order = ORDER_ID_RE.test(orderId) ? ledger.getOrder(auth.userId, orderId) : null;
        if (order === null) throw new AppError(ErrorCodes.NOT_FOUND, 'Order not found', 404);
        return demoOk({ order });
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/demo\/trades$/,
      auth: true,
      handler: ({ auth, url }) => demoOk(ledger.listTrades(auth.userId, { limit: intParam(url, 'limit', 50, 1, 200), before: cursorParam(url), symbol: symbolFilter(url) })),
    },
    {
      method: 'GET',
      pattern: /^\/v1\/demo\/ledger$/,
      auth: true,
      handler: ({ auth, url }) => demoOk(ledger.listLedger(auth.userId, { limit: intParam(url, 'limit', 50, 1, 200), before: cursorParam(url) })),
    },
    {
      method: 'GET',
      pattern: /^\/v1\/portfolio$/,
      auth: true,
      handler: ({ auth }) => {
        // Opening the portfolio also records today's value (only when every price is live).
        portfolio.snapshot(auth.userId);
        return demoOk(portfolio.get(auth.userId));
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/portfolio\/history$/,
      auth: true,
      handler: ({ auth, url }) => {
        const days = intParam(url, 'days', 30, 2, 90);
        if (![7, 30, 90].includes(days)) throw badRequest('days must be 7, 30 or 90');
        return demoOk(portfolio.history(auth.userId, days));
      },
    },

    // ---------------------------------------------------------------- futures simulator (DEMO, virtual funds)
    {
      method: 'GET',
      pattern: /^\/v1\/futures\/limits$/,
      auth: true,
      handler: () => demoOk(requireFutures(true).limits()),
    },
    {
      method: 'GET',
      pattern: /^\/v1\/futures\/preview$/,
      auth: true,
      handler: ({ auth, url }) => {
        const futures = requireFutures();
        return demoOk(futures.preview(auth.userId, parseFuturesPreview(url)));
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/futures\/positions$/,
      auth: true,
      handler: ({ auth }) => demoOk({ items: requireFutures(true).openPositions(auth.userId) }),
    },
    {
      method: 'GET',
      pattern: /^\/v1\/futures\/history$/,
      auth: true,
      handler: ({ auth, url }) => demoOk(requireFutures(true).history(auth.userId, { limit: intParam(url, 'limit', 50, 1, 200), before: cursorParam(url) })),
    },
    {
      method: 'POST',
      pattern: /^\/v1\/futures\/positions$/,
      auth: true,
      handler: async ({ auth, req, ip }) => {
        const futures = requireFutures();
        const decision = orderLimiter.take(`user:${auth.userId}`);
        if (!decision.allowed) throw new AppError(ErrorCodes.RATE_LIMITED, 'Too many orders, slow down', 429, { retryAfterMs: decision.retryAfterMs });
        notInMaintenance();
        const input = parseFuturesOpen(await readJson(req, config.api.bodyLimitBytes));
        priceCheck(input.symbol, auth.userId);
        const outcome = futures.open(auth.userId, input);
        if (!outcome.replayed) audit?.record('futures.opened', { userId: auth.userId, ip, details: { positionId: outcome.position.positionId, symbol: outcome.position.symbol, side: outcome.position.side, leverage: outcome.position.leverage, stopLoss: outcome.position.stopLoss, takeProfit: outcome.position.takeProfit } });
        return demoOk(outcome, outcome.replayed ? 200 : 201);
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/futures\/positions\/([^/]+)\/close$/,
      auth: true,
      handler: async ({ auth, req, params, ip }) => {
        const futures = requireFutures(true);
        const decision = orderLimiter.take(`user:${auth.userId}`);
        if (!decision.allowed) throw new AppError(ErrorCodes.RATE_LIMITED, 'Too many orders, slow down', 429, { retryAfterMs: decision.retryAfterMs });
        const positionId = params[0] ?? '';
        if (!FUTURES_ID_RE.test(positionId)) throw new AppError(ErrorCodes.NOT_FOUND, 'Позиция не найдена', 404);
        const input = parseFuturesClose(await readJson(req, config.api.bodyLimitBytes), positionId);
        const outcome = futures.close(auth.userId, input);
        if (!outcome.replayed) audit?.record('futures.closed', { userId: auth.userId, ip, details: { positionId, liquidated: outcome.liquidated, closedQuantity: outcome.closedQuantity } });
        return demoOk(outcome, outcome.replayed ? 200 : 201);
      },
    },
    {
      // Risk-reducing, so it stays allowed while the `futures` flag is off (like closing).
      method: 'POST',
      pattern: /^\/v1\/futures\/positions\/([^/]+)\/protection$/,
      auth: true,
      handler: async ({ auth, req, params, ip }) => {
        const futures = requireFutures(true);
        const decision = orderLimiter.take(`user:${auth.userId}`);
        if (!decision.allowed) throw new AppError(ErrorCodes.RATE_LIMITED, 'Too many orders, slow down', 429, { retryAfterMs: decision.retryAfterMs });
        const positionId = params[0] ?? '';
        if (!FUTURES_ID_RE.test(positionId)) throw new AppError(ErrorCodes.NOT_FOUND, 'Позиция не найдена', 404);
        const input = parseFuturesProtect(await readJson(req, config.api.bodyLimitBytes), positionId);
        const outcome = futures.protect(auth.userId, input);
        if (!outcome.replayed) audit?.record('futures.protection_changed', { userId: auth.userId, ip, details: { positionId, stopLoss: outcome.position.stopLoss, takeProfit: outcome.position.takeProfit } });
        return demoOk(outcome, outcome.replayed ? 200 : 201);
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/futures\/positions\/([^/]+)$/,
      auth: true,
      handler: ({ auth, params }) => {
        const futures = requireFutures(true);
        const id = params[0] ?? '';
        const position = FUTURES_ID_RE.test(id) ? futures.get(auth.userId, id) : null;
        if (position === null) throw new AppError(ErrorCodes.NOT_FOUND, 'Позиция не найдена', 404);
        return demoOk({ position });
      },
    },

    // ---------------------------------------------------------------- Phase 11: performance and journal
    {
      method: 'GET',
      pattern: /^\/v1\/portfolio\/performance$/,
      auth: true,
      handler: ({ auth, url }) => demoOk(portfolio.performance(auth.userId, intParam(url, 'days', 30, 1, 365))),
    },
    {
      method: 'GET',
      pattern: /^\/v1\/journal$/,
      auth: true,
      handler: ({ auth, url }) => {
        const tag = url.searchParams.get('tag');
        if (tag !== null && (tag.length === 0 || tag.length > 24)) throw badRequest('tag must be 1–24 characters');
        return demoOk(requireJournal().list(auth.userId, { limit: intParam(url, 'limit', 50, 1, 200), offset: intParam(url, 'cursor', 0, 0, 100_000), symbol: symbolFilter(url), tag: tag?.toLowerCase() ?? null }));
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/journal\/stats$/,
      auth: true,
      handler: ({ auth }) => demoOk(requireJournal().stats(auth.userId, portfolio.performance(auth.userId, 30).pairs)),
    },
    {
      method: 'GET',
      pattern: /^\/v1\/journal\/export$/,
      auth: true,
      handler: ({ auth }) => ({
        status: 200,
        body: null,
        raw: requireJournal().exportCsv(auth.userId),
        headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="veltrix-demo-journal.csv"' },
      }),
    },
    {
      method: 'PATCH',
      pattern: /^\/v1\/journal\/([^/]+)$/,
      auth: true,
      handler: async ({ auth, req, params }) => {
        const orderId = params[0] ?? '';
        if (!ORDER_ID_RE.test(orderId)) throw new AppError(ErrorCodes.NOT_FOUND, 'Journal entry not found', 404);
        return demoOk({ entry: requireJournal().update(auth.userId, orderId, parseJournalUpdate(await readJson(req, config.api.bodyLimitBytes))) });
      },
    },
    {
      method: 'DELETE',
      pattern: /^\/v1\/journal\/([^/]+)$/,
      auth: true,
      handler: ({ auth, params }) => {
        const orderId = params[0] ?? '';
        if (!ORDER_ID_RE.test(orderId)) throw new AppError(ErrorCodes.NOT_FOUND, 'Journal entry not found', 404);
        return demoOk({ entry: requireJournal().remove(auth.userId, orderId) });
      },
    },

    // ---------------------------------------------------------------- notifications and alerts
    {
      method: 'GET',
      pattern: /^\/v1\/notifications$/,
      auth: true,
      handler: ({ auth, url }) =>
        ok(notifications.list(auth.userId, { limit: intParam(url, 'limit', 30, 1, 100), before: cursorParam(url), unreadOnly: url.searchParams.get('unreadOnly') === 'true' })),
    },
    {
      method: 'POST',
      pattern: /^\/v1\/notifications\/read$/,
      auth: true,
      handler: async ({ auth, body }) => {
        const reader = await body();
        const ids = reader.optionalStringArray('ids', { max: 80, maxItems: 100, pattern: /^ntf_[A-Za-z0-9-]{8,64}$/, hint: 'ids must be notification ids' });
        const all = reader.optionalBoolean('all');
        reader.finish();
        if ((ids === undefined) === (all !== true)) throw badRequest('Send either "ids" or "all": true');
        const changed = notifications.markRead(auth.userId, all === true ? 'all' : (ids ?? []));
        return ok({ marked: changed, unreadCount: notifications.unreadCount(auth.userId) });
      },
    },
    // ---------------------------------------------------------------- favourites (watchlist)
    {
      method: 'GET',
      pattern: /^\/v1\/watchlist$/,
      auth: true,
      handler: ({ auth }) => ok(requireWatchlist().list(auth.userId)),
    },
    {
      method: 'POST',
      pattern: /^\/v1\/watchlist$/,
      auth: true,
      handler: async ({ auth, body }) => {
        const reader = await body();
        const coinId = reader.string('coinId', { max: 100 });
        reader.finish();
        return ok(requireWatchlist().add(auth.userId, coinId));
      },
    },
    {
      method: 'DELETE',
      pattern: /^\/v1\/watchlist\/([^/]+)$/,
      auth: true,
      handler: ({ auth, params }) => ok(requireWatchlist().remove(auth.userId, coinParam(params))),
    },
    {
      method: 'POST',
      pattern: /^\/v1\/watchlist\/import$/,
      auth: true,
      handler: async ({ auth, body }) => {
        const reader = await body();
        const items = reader.optionalArray('coinIds', 500);
        reader.finish();
        if (items === undefined) throw badRequest('coinIds is required');
        const ids = items.map((item, index) => {
          if (typeof item !== 'string') throw badRequest(`coinIds[${index}] must be a string`);
          return item;
        });
        return ok(requireWatchlist().import(auth.userId, [...new Set(ids)]));
      },
    },
    { method: 'GET', pattern: /^\/v1\/alerts$/, auth: true, handler: ({ auth }) => ok({ alerts: alerts.list(auth.userId), maxAlerts: config.alerts.maxPerUser, checkIntervalMs: config.alerts.checkIntervalMs }) },
    {
      method: 'POST',
      pattern: /^\/v1\/alerts$/,
      auth: true,
      handler: async ({ auth, body }) => {
        const reader = await body();
        const parsed = alertInput(reader);
        if (reader.has('changePercent') && reader.has('targetPrice')) throw badRequest('give targetPrice or changePercent, not both');
        reader.finish();
        const input = await withPercentTarget(parsed, gateway);
        return ok({ alert: alerts.create(auth.userId, input) }, 201);
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/alerts\/import$/,
      auth: true,
      handler: async ({ auth, body }) => {
        const reader = await body();
        const items = reader.optionalArray('alerts', 100);
        reader.finish();
        if (items === undefined) throw badRequest('alerts is required');
        const inputs = items.map((item, index) => {
          try {
            const itemReader = BodyReader.from(item);
            const input = alertInput(itemReader);
            itemReader.finish();
            return input;
          } catch (error) {
            throw isAppError(error) ? badRequest(`alerts[${index}]: ${error.message}`) : error;
          }
        });
        return ok(alerts.importAlerts(auth.userId, inputs));
      },
    },
    {
      method: 'PATCH',
      pattern: /^\/v1\/alerts\/([^/]+)$/,
      auth: true,
      handler: async ({ auth, params, body }) => {
        const id = idParam(params, 'alr');
        const reader = await body();
        const enabled = reader.optionalBoolean('enabled');
        const condition = reader.optionalOneOf<AlertCondition>('condition', ['above', 'below']);
        const targetPrice = reader.optionalDecimal('targetPrice', { positive: true });
        reader.finish();
        return ok({ alert: alerts.update(auth.userId, id, { ...(enabled !== undefined ? { enabled } : {}), ...(condition ? { condition } : {}), ...(targetPrice ? { targetPrice } : {}) }) });
      },
    },
    {
      method: 'DELETE',
      pattern: /^\/v1\/alerts\/([^/]+)$/,
      auth: true,
      handler: ({ auth, params }) => {
        alerts.remove(auth.userId, idParam(params, 'alr'));
        return ok({ deleted: true });
      },
    },

    // ---------------------------------------------------------------- AI Assistant / AI Support
    { method: 'GET', pattern: /^\/v1\/ai\/status$/, auth: true, handler: ({ auth }) => ok(ai.status(auth.userId)) },
    {
      method: 'GET',
      pattern: /^\/v1\/ai\/conversations$/,
      auth: true,
      handler: ({ auth, url }) => {
        const product = url.searchParams.get('product');
        if (product !== 'assistant' && product !== 'support') throw badRequest('product must be "assistant" or "support"');
        return ok({ conversations: ai.listConversations(auth.userId, product) });
      },
    },
    {
      method: 'DELETE',
      pattern: /^\/v1\/ai\/conversations$/,
      auth: true,
      handler: ({ auth, url }) => {
        const product = url.searchParams.get('product');
        if (product !== 'assistant' && product !== 'support') throw badRequest('product must be "assistant" or "support"');
        return ok({ deleted: ai.deleteAllConversations(auth.userId, product) });
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/ai\/conversations$/,
      auth: true,
      handler: async ({ auth, body }) => {
        const reader = await body();
        const product = reader.oneOf('product', ['assistant', 'support'] as const);
        reader.finish();
        return ok({ conversation: ai.createConversation(auth.userId, product) }, 201);
      },
    },
    { method: 'GET', pattern: /^\/v1\/ai\/conversations\/([^/]+)$/, auth: true, handler: ({ auth, params }) => ok({ conversation: ai.getConversation(auth.userId, idParam(params, 'aic')) }) },
    {
      method: 'DELETE',
      pattern: /^\/v1\/ai\/conversations\/([^/]+)$/,
      auth: true,
      handler: ({ auth, params }) => {
        ai.deleteConversation(auth.userId, idParam(params, 'aic'));
        return ok({ deleted: true });
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/ai\/conversations\/([^/]+)\/messages$/,
      auth: true,
      handler: async ({ auth, params, body }) => {
        const id = idParam(params, 'aic');
        const reader = await body();
        const text = reader.string('text', { max: 20_000, trim: false });
        const clientMessageId = reader.optionalString('clientMessageId', { max: 64, pattern: /^[A-Za-z0-9_-]{8,64}$/, hint: '8-64 letters, digits, "-" or "_"' });
        // Phase 6: RU/EN switch in the app; omitted = the language of the question.
        const language = (reader.optionalString('language', { max: 4, pattern: /^(ru|en|auto)$/, hint: 'language must be ru, en or auto' }) ?? 'auto') as 'ru' | 'en' | 'auto';
        // Phase 9: what the user is looking at, for AI Assistant (the server reads the numbers itself).
        const symbol = reader.optionalOneOf('symbol', hub.pairs.map((p) => p.symbol));
        const interval = reader.optionalOneOf('interval', ['1m', '5m', '15m', '1h', '4h', '1d', '1w'] as const);
        reader.finish();
        // The «ai» flag stops the provider calls on the server, not just the button in the app.
        if (options.flags?.isOn('ai') === false) throw new AppError(ErrorCodes.FEATURE_DISABLED, 'AI временно отключён администратором', 403);
        return ok(await ai.sendMessage(auth.userId, id, text, clientMessageId, language, { symbol, interval }), 201);
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/ai\/messages\/([^/]+)\/feedback$/,
      auth: true,
      handler: async ({ auth, params, body }) => {
        const id = idParam(params, 'aim');
        const reader = await body();
        const rating = reader.string('rating', { max: 8, pattern: /^(up|down|none)$/, hint: 'rating must be up, down or none' });
        reader.finish();
        return ok(ai.rateMessage(auth.userId, id, rating === 'none' ? null : (rating as 'up' | 'down')));
      },
    },
    ...(options.community === undefined ? [] : communityRoutes({ community: options.community, ...(options.flags !== undefined ? { flags: options.flags } : {}), staff })),
    ...(options.compliance === undefined || audit === undefined ? [] : complianceRoutes({ compliance: options.compliance, bodyLimitBytes: config.api.bodyLimitBytes, audit: (event, context) => audit.record(event, context), staff, confirmPassword: confirmStaff })),
    // ---------------------------------------------------------------- operator monitoring
    // ------------------------------------------------------------ Final release: admin panel
    {
      method: 'GET',
      pattern: /^\/v1\/admin\/me$/,
      auth: true,
      handler: ({ auth, ip }) => {
        const admin = staff(auth, 'overview.read', ip);
        return ok({ roles: admin.rolesOf(auth.userId), permissions: admin.permissionsOf(auth.userId) });
      },
    },
    { method: 'GET', pattern: /^\/v1\/admin\/overview$/, auth: true, handler: ({ auth, ip }) => ok(staff(auth, 'overview.read', ip).overview(options.adminStatus?.() ?? {})) },
    {
      method: 'GET',
      pattern: /^\/v1\/admin\/users$/,
      auth: true,
      handler: ({ auth, ip, url }) => {
        const admin = staff(auth, 'users.read', ip);
        const q = url.searchParams.get('q') ?? '';
        if (q.length > 254) throw badRequest('q is too long');
        return ok({ items: admin.searchUsers(q, intParam(url, 'limit', 50, 1, 200), admin.permissionsOf(auth.userId).includes('users.email')) });
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/admin\/users\/([^/]+)$/,
      auth: true,
      handler: ({ auth, ip, params }) => {
        const admin = staff(auth, 'users.read', ip);
        return ok(admin.user(userParam(params), admin.permissionsOf(auth.userId).includes('users.email')));
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/admin\/users\/([^/]+)\/suspend$/,
      auth: true,
      handler: async ({ auth, ip, params, body }) => {
        const admin = staff(auth, 'users.suspend', ip);
        const reader = await body();
        const password = reader.string('password', PASSWORD_FIELD);
        const reason = reader.string('reason', { max: 200, hint: 'reason: up to 200 characters' });
        reader.finish();
        await confirmStaff(auth.userId, password, ip);
        admin.suspend(auth.userId, userParam(params), reason, ip);
        return ok(admin.user(userParam(params), true));
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/admin\/users\/([^/]+)\/restore$/,
      auth: true,
      handler: async ({ auth, ip, params, body }) => {
        const admin = staff(auth, 'users.suspend', ip);
        const reader = await body();
        const password = reader.string('password', PASSWORD_FIELD);
        reader.finish();
        await confirmStaff(auth.userId, password, ip);
        admin.restore(auth.userId, userParam(params), ip);
        return ok(admin.user(userParam(params), true));
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/admin\/users\/([^/]+)\/sessions\/revoke$/,
      auth: true,
      handler: async ({ auth, ip, params, body }) => {
        const admin = staff(auth, 'users.sessions', ip);
        const reader = await body();
        const password = reader.string('password', PASSWORD_FIELD);
        reader.finish();
        await confirmStaff(auth.userId, password, ip);
        return ok({ ended: admin.endSessions(auth.userId, userParam(params), ip) });
      },
    },
    {
      method: 'PATCH',
      pattern: /^\/v1\/admin\/users\/([^/]+)\/roles$/,
      auth: true,
      handler: async ({ auth, ip, params, body }) => {
        const admin = staff(auth, 'roles.manage', ip);
        const reader = await body();
        const roles = reader.optionalStringArray('roles', { max: 20, maxItems: 3, pattern: /^(support|moderator|admin)$/, hint: 'roles: support, moderator, admin' }) ?? [];
        const password = reader.string('password', PASSWORD_FIELD);
        reader.finish();
        await confirmStaff(auth.userId, password, ip);
        return ok({ roles: admin.setRoles(auth.userId, userParam(params), roles.filter((r): r is Role => (ROLES as readonly string[]).includes(r)), ip) });
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/admin\/flags$/,
      auth: true,
      handler: ({ auth, ip }) => {
        staff(auth, 'overview.read', ip);
        return ok({ items: options.flags?.list() ?? [] });
      },
    },
    {
      method: 'PATCH',
      pattern: /^\/v1\/admin\/flags\/([^/]+)$/,
      auth: true,
      handler: async ({ auth, ip, params, body }) => {
        staff(auth, 'flags.manage', ip);
        const key = params[0] ?? '';
        if (!(FLAGS as readonly string[]).includes(key) || options.flags === undefined) throw new AppError(ErrorCodes.NOT_FOUND, 'Not found', 404);
        const reader = await body();
        const enabled = reader.optionalBoolean('enabled');
        const password = reader.string('password', PASSWORD_FIELD);
        reader.finish();
        if (enabled === undefined) throw badRequest('enabled must be true or false');
        await confirmStaff(auth.userId, password, ip);
        options.flags.set(key as FlagKey, enabled, auth.userId);
        audit?.record('admin.flag_changed', { userId: auth.userId, ip, details: { flag: key, enabled } });
        return ok({ items: options.flags.list() });
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/admin\/tickets$/,
      auth: true,
      handler: ({ auth, ip, url }) => {
        const admin = staff(auth, 'tickets.read', ip);
        const progress = url.searchParams.get('progress');
        if (progress !== null && !(TICKET_PROGRESS as readonly string[]).includes(progress)) throw badRequest('progress: open, in_progress or resolved');
        return ok({ items: admin.tickets(progress as (typeof TICKET_PROGRESS)[number] | null, intParam(url, 'limit', 50, 1, 200), admin.permissionsOf(auth.userId).includes('users.email')) });
      },
    },
    {
      method: 'PATCH',
      pattern: /^\/v1\/admin\/tickets\/([^/]+)$/,
      auth: true,
      handler: async ({ auth, ip, params, body }) => {
        const admin = staff(auth, 'tickets.update', ip);
        const id = idParam(params, 'tkt');
        const reader = await body();
        const progress = reader.optionalString('progress', { max: 20, pattern: /^(open|in_progress|resolved)$/, hint: 'progress: open, in_progress or resolved' });
        const priority = reader.optionalString('priority', { max: 20, pattern: /^(low|normal|high|urgent)$/, hint: 'priority: low, normal, high or urgent' });
        const reply = reader.optionalString('reply', { min: 1, max: 4000 });
        reader.finish();
        if (progress === undefined && priority === undefined && reply === undefined) throw badRequest('nothing to change');
        admin.updateTicket(auth.userId, id, { ...(progress !== undefined ? { progress: progress as (typeof TICKET_PROGRESS)[number] } : {}), ...(priority !== undefined ? { priority: priority as (typeof TICKET_PRIORITY)[number] } : {}), ...(reply !== undefined ? { reply } : {}) }, ip);
        return ok({ updated: true });
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/admin\/security-events$/,
      auth: true,
      handler: ({ auth, ip, url }) => {
        staff(auth, 'security.read', ip);
        const event = url.searchParams.get('event') ?? undefined;
        if (event !== undefined && !/^[a-z_.]{3,40}$/.test(event)) throw badRequest('event must look like auth.login');
        return ok({ items: audit === undefined ? [] : audit.recent({ limit: intParam(url, 'limit', 100, 1, 500), ...(event !== undefined ? { event } : {}) }) });
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/ops\/ai$/,
      auth: false,
      handler: ({ req, ip }) => {
        requireOps(req, ip);
        return ok(ai.opsReport());
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/ops\/ai\/probe$/,
      auth: false,
      handler: async ({ req, ip }) => {
        requireOps(req, ip, 'write');
        return ok(await ai.probe());
      },
    },
    {
      // Phase 12: a full reconciliation of the DEMO books, on request. Totals only, no personal data.
      method: 'GET',
      pattern: /^\/v1\/ops\/reconciliation$/,
      auth: false,
      handler: ({ req, ip }) => {
        requireOps(req, ip);
        if (options.reconciliation === undefined) throw new AppError(ErrorCodes.NOT_FOUND, 'Not found', 404);
        return ok(options.reconciliation.run({ users: 'all' }));
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/ops\/audit$/,
      auth: false,
      handler: ({ req, ip, url }) => {
        requireOps(req, ip);
        if (audit === undefined) return ok({ items: [] });
        const event = url.searchParams.get('event') ?? undefined;
        if (event !== undefined && !/^[a-z_.]{3,40}$/.test(event)) throw badRequest('event must look like auth.login');
        return ok({ items: audit.recent({ limit: intParam(url, 'limit', 100, 1, 1_000), ...(event !== undefined ? { event } : {}) }) });
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/ops\/metrics$/,
      auth: false,
      handler: ({ req, ip }) => {
        requireOps(req, ip, 'read', true);
        if (options.metrics === undefined) throw new AppError(ErrorCodes.NOT_FOUND, 'Not found', 404);
        return { status: 200, body: null, raw: options.metrics.render(options.gauges?.() ?? []), headers: { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' } };
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/ops\/integrity$/,
      auth: false,
      handler: ({ req, ip }) => {
        requireOps(req, ip, 'read', true);
        if (options.integrity === undefined) throw new AppError(ErrorCodes.NOT_FOUND, 'Not found', 404);
        return ok(options.integrity());
      },
    },
    { method: 'GET', pattern: /^\/v1\/support\/status$/, auth: true, handler: () => ok(support.status(ai.status(null).support.available)) },
    {
      method: 'GET',
      pattern: /^\/v1\/support\/articles$/,
      auth: false,
      handler: ({ url }) => {
        const query = (url.searchParams.get('q') ?? '').slice(0, 200);
        return ok({ articles: searchArticles(query, 10) });
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/support\/articles\/([^/]+)$/,
      auth: false,
      handler: ({ params }) => {
        const article = /^[a-z0-9-]{1,60}$/.test(params[0] ?? '') ? getArticle(params[0] ?? '') : undefined;
        if (article === undefined) throw new AppError(ErrorCodes.NOT_FOUND, 'Article not found', 404);
        return ok({ article });
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/support\/classify$/,
      auth: true,
      handler: async ({ body }) => {
        const reader = await body();
        const text = reader.string('text', { min: 1, max: 4_000 });
        reader.finish();
        const { category } = classifySupportText(text);
        return ok({ category, label: CATEGORY_LABEL[category] });
      },
    },
    { method: 'GET', pattern: /^\/v1\/support\/tickets$/, auth: true, handler: ({ auth }) => ok({ tickets: support.list(auth.userId) }) },
    {
      method: 'POST',
      pattern: /^\/v1\/support\/tickets$/,
      auth: true,
      handler: async ({ auth, body }) => {
        const reader = await body();
        // Omitted = decided on the server from the text (support-classifier.ts).
        const category = reader.optionalOneOf<TicketCategory>('category', TICKET_CATEGORIES);
        const subject = reader.string('subject', { min: 3, max: 120 });
        const message = reader.string('message', { min: 10, max: 4_000 });
        reader.finish();
        const user = accounts.getUser(auth.userId);
        return ok({ ticket: await support.create(auth.userId, user.email, { category, subject, message }) }, 201);
      },
    },
    // Passkeys (WebAuthn): see passkey-routes.ts and docs/security/PASSKEYS.md.
    // LIVE trading (/v1/live/*, /v1/admin/live/*): see src/live-trading/live-routes.ts and docs/live/.
    ...(options.live !== undefined && options.flags !== undefined
      ? liveModeRoutes<Result>({ live: options.live, flags: options.flags, ok, now, confirmPassword: (userId, password, ip) => accounts.confirmPassword(userId, password, ip), staff, audit: (event, context) => audit?.record(event, context) })
      : []),
    ...(options.passkeys !== undefined ? passkeyRoutes<Result>({ accounts, passkeys: options.passkeys, ok, sessionResult, throttleAuth, client, notFound: () => new AppError(ErrorCodes.NOT_FOUND, 'Not found', 404) }) : []),
  ];

  function corsHeaders(req: IncomingMessage): Record<string, string> {
    const origin = req.headers.origin;
    if (typeof origin !== 'string' || !cors.has(origin)) return {};
    return {
      'access-control-allow-origin': origin,
      vary: 'Origin',
      'access-control-expose-headers': 'x-request-id, retry-after, x-veltrix-source, x-veltrix-cache, x-veltrix-fetched-at, x-veltrix-age-ms',
    };
  }

  /** Phase 10: Strict-Transport-Security (browsers ignore it on plain http, so it is safe behind a TLS proxy). */
  const hstsHeaders: Record<string, string> = config.api.hstsMaxAgeSeconds > 0 ? { 'strict-transport-security': `max-age=${config.api.hstsMaxAgeSeconds}` } : {};

  function send(res: ServerResponse, status: number, text: string, extra: Record<string, string>): void {
    if (res.headersSent) return;
    res.writeHead(status, { ...BASE_HEADERS, ...hstsHeaders, ...extra, 'content-length': String(Buffer.byteLength(text)) });
    res.end(text);
  }

  function errorBody(error: AppError): ApiErrorBody {
    // LIVE error codes (LIVE_TRADING_CLOSED, VENUE_*) are not in the shared DEMO contract (api-types.ts is
    // copied verbatim into the app); they are documented in docs/API.md and docs/live/.
    return { ok: false, error: { code: error.code as ApiErrorBody['error']['code'], message: error.message, ...(error.details !== undefined ? { details: { ...error.details } } : {}) } };
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const started = now();
    const requestId = randomUUID();
    const ip = clientIp(req, config.trustProxy, config.trustProxyHops ?? 0);
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      url = new URL('http://localhost/');
    }
    const extra: Record<string, string> = { 'x-request-id': requestId, ...corsHeaders(req) };
    // Read by the request log in `finally`, also when the error handler itself fails.
    // eslint-disable-next-line no-useless-assignment
    let status = 500;
    let userId: string | undefined;
    try {
      if (req.method === 'OPTIONS') {
        // CORS preflight: only for allow-listed origins (CORS_ALLOWED_ORIGINS); native apps never send it.
        if (extra['access-control-allow-origin'] === undefined) throw new AppError(ErrorCodes.NOT_FOUND, 'Not found', 404);
        status = 204;
        res.writeHead(204, {
          ...extra,
          'access-control-allow-methods': 'GET, POST, PATCH, DELETE',
          'access-control-allow-headers': 'authorization, content-type, x-veltrix-client',
          'access-control-max-age': '600',
        });
        res.end();
        return;
      }
      const limit = ipLimiter.take(`ip:${ip}`);
      if (!limit.allowed) throw new AppError(ErrorCodes.RATE_LIMITED, 'Too many requests, slow down', 429, { retryAfterMs: limit.retryAfterMs });
      const matches = routes.filter((route) => route.pattern.test(url.pathname));
      if (matches.length === 0) throw new AppError(ErrorCodes.NOT_FOUND, 'Not found', 404);
      const route = matches.find((candidate) => candidate.method === req.method);
      if (route === undefined) {
        extra.allow = [...new Set(matches.map((m) => m.method))].join(', ');
        throw new AppError(ErrorCodes.METHOD_NOT_ALLOWED, 'Method not allowed', 405);
      }
      let params: string[];
      try {
        params = route.pattern.exec(url.pathname)?.slice(1).map((p) => decodeURIComponent(p)) ?? [];
      } catch {
        throw badRequest('Malformed URL encoding in the path');
      }
      let auth: AuthContext = { userId: '', sessionId: '' };
      if (route.auth) {
        // Mobile apps: Authorization header. Website: HttpOnly cookie, only with the web client header.
        const token = bearer(req) ?? (isWeb(req) ? sessionCookie(req) : null);
        const resolved = token === null ? null : accounts.authenticate(token);
        if (resolved === null) throw unauthorized();
        auth = resolved;
        userId = resolved.userId;
      }
      const result = await route.handler({
        req,
        url,
        ip,
        params,
        auth,
        body: async () => BodyReader.from(await readJson(req, config.api.bodyLimitBytes)),
      });
      status = result.status;
      send(res, status, result.raw ?? JSON.stringify(result.body), { ...extra, ...result.headers });
    } catch (error) {
      if (isAppError(error)) {
        status = error.httpStatus;
        if (status === 429 || (status === 503 && error.details?.retryAfterMs !== undefined)) {
          const retry = Number(error.details?.retryAfterMs ?? 1000);
          extra['retry-after'] = String(Math.max(1, Math.ceil(retry / 1000)));
        }
        if (status === 401 && error.code === ErrorCodes.UNAUTHORIZED) extra['www-authenticate'] = 'Bearer';
        if (status === 413) extra.connection = 'close';
        send(res, status, JSON.stringify(errorBody(error)), extra);
        if (status === 413) req.destroy();
      } else {
        status = 500;
        logger.error('Unhandled error in HTTP handler', { requestId, error });
        send(res, 500, JSON.stringify({ ok: false, error: { code: ErrorCodes.INTERNAL_ERROR, message: 'Internal error' } } satisfies ApiErrorBody), extra);
      }
    } finally {
      const elapsed = now() - started;
      options.metrics?.record(routeGroup(url.pathname), status, elapsed, now());
      options.securityMonitor?.observe({ ip, status, method: req.method ?? '', target: req.url ?? '' });
      logger.info('HTTP request', { requestId, method: req.method, path: url.pathname, status, ms: now() - started, ip, ...(userId !== undefined ? { userId } : {}) });
    }
  }

  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    handle(req, res).catch((error: unknown) => {
      logger.error('HTTP handler crashed', { error });
      if (!res.headersSent) send(res, 500, JSON.stringify({ ok: false, error: { code: ErrorCodes.INTERNAL_ERROR, message: 'Internal error' } }), {});
      else res.destroy();
    });
  };
  return Object.assign(handler, { routes: routes.map((r): RouteInfo => ({ method: r.method, pattern: r.pattern, auth: r.auth })) });
}
