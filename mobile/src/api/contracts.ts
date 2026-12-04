/**
 * VeltriX 1.0 public API contracts (HTTP + WebSocket).
 *
 * This file contains ONLY types, no runtime code, so it is copied verbatim into the mobile app
 * (mobile/src/api/contracts.ts and backend/mobile-types/veltrix-api.ts must stay identical to this
 * file; tests/contracts.test.ts checks it).
 *
 * Conventions:
 *  - every price, size, amount and percent is a DECIMAL STRING ("60000.5"), never a JSON number;
 *    do not convert money to floating point for any calculation, only for display;
 *  - every timestamp is Unix time in milliseconds (number), UTC;
 *  - every DEMO object carries `mode: "DEMO"`: nothing here ever touches real money;
 *  - lists are newest first; `nextCursor` is passed back as `?before=` to get the next page.
 */

export type DemoMode = 'DEMO';
export type OrderSide = 'BUY' | 'SELL';
/**
 * FILLED / PARTIALLY_FILLED / REJECTED: final states of a market order (the unfilled rest is cancelled).
 * Limit orders (Phase 5): NEW (open, nothing filled) → PARTIALLY_FILLED (open, part filled) →
 * FILLED; or CANCELLED (by the user; `filledQuantity` keeps what was filled before). `open` says
 * whether the order still waits in the book.
 */
/** EXPIRED (final release): a LIMIT order with expiresAt reached its time; the reserved rest was returned. */
export type OrderStatus = 'NEW' | 'FILLED' | 'PARTIALLY_FILLED' | 'CANCELLED' | 'REJECTED' | 'EXPIRED';
/**
 * Phase 11 adds conditional orders. They wait (status NEW, `triggered: false`) until the VeltriX price of
 * their side (SELL: bid, BUY: ask) reaches `stopPrice`, then execute:
 *  - STOP_MARKET (Stop Loss / Stop-Market): SELL below the price, BUY above it; executes like a market
 *    order bounded by `limitPrice` = stop ± the slippage bound;
 *  - TAKE_PROFIT: SELL above the price, BUY below it; executes like STOP_MARKET;
 *  - STOP_LIMIT: either direction; becomes a LIMIT order at `limitPrice`.
 * OCO = a LIMIT leg and a STOP leg with one shared reservation: the first leg that fills or triggers
 * cancels the other.
 */
export type OrderType = 'MARKET' | 'LIMIT' | 'STOP_MARKET' | 'STOP_LIMIT' | 'TAKE_PROFIT';
export type RejectReason = 'INSUFFICIENT_FUNDS' | 'NO_LIQUIDITY' | 'BELOW_MIN_NOTIONAL' | 'ABOVE_MAX_NOTIONAL';

/** connecting -> syncing -> live; live -> stale when data stops; any -> disconnected on connection loss. */
export type MarketStatus = 'connecting' | 'syncing' | 'live' | 'stale' | 'disconnected';

export type QuoteUnavailableReason =
  | 'NO_BOOK'
  | 'STALE'
  | 'INVALID_PRICE'
  | 'CROSSED_MARKET'
  | 'RAW_SPREAD_TOO_WIDE'
  | 'QUOTE_NOT_POSITIVE';

// ---------------------------------------------------------------- envelopes

export interface ApiSuccess<T> {
  ok: true;
  data: T;
}

/** Envelope of every /v1/demo/* and /v1/portfolio response. */
export interface DemoApiSuccess<T> {
  ok: true;
  mode: DemoMode;
  data: T;
}

export interface ApiErrorBody {
  ok: false;
  error: { code: ApiErrorCode; message: string; details?: Record<string, unknown> };
}

export type ApiErrorCode =
  | 'INVALID_REQUEST'
  | 'INVALID_QUANTITY'
  | 'INVALID_PRICE'
  | 'ORDER_NOT_OPEN'
  | 'UNAUTHORIZED'
  /** Final release: the password was right; send a code from the authenticator app to POST /v1/auth/mfa (details: challenge, expiresAt). */
  | 'MFA_REQUIRED'
  /** Final release: the one-time code was wrong, already used or the challenge expired (details.restart: sign in again). */
  | 'MFA_INVALID'
  /** Final release: staff must switch on two-factor sign-in before using the admin panel (403). */
  | 'MFA_SETUP_REQUIRED'
  /** Final release: this staff role may not do that (403). */
  | 'FORBIDDEN'
  /** Final release: the account was suspended by the platform; sign-in is refused (403, reversible). */
  | 'ACCOUNT_SUSPENDED'
  /** Final release: maintenance mode; new orders, account resets and registrations wait (503). */
  | 'MAINTENANCE'
  | 'INVALID_CREDENTIALS'
  | 'EMAIL_TAKEN'
  | 'WEAK_PASSWORD'
  | 'UNKNOWN_SYMBOL'
  | 'LIMIT_REACHED'
  | 'INVALID_STOP_LOSS'
  | 'INVALID_TAKE_PROFIT'
  | 'LEVERAGE_LIMIT_EXCEEDED'
  | 'MARGIN_SHARE_LIMIT_EXCEEDED'
  | 'INSUFFICIENT_FUNDS'
  | 'UPSTREAM_UNAVAILABLE'
  | 'AI_UNAVAILABLE'
  | 'AI_LIMIT_REACHED'
  | 'FEATURE_DISABLED'
  | 'NOT_FOUND'
  | 'METHOD_NOT_ALLOWED'
  | 'PAYLOAD_TOO_LARGE'
  | 'UNSUPPORTED_MEDIA_TYPE'
  | 'RATE_LIMITED'
  | 'IDEMPOTENCY_CONFLICT'
  | 'MARKET_DATA_UNAVAILABLE'
  /** Phase 12: the execution price disagrees with the reference venues; new orders on the pair wait (503). */
  | 'PRICE_CHECK_FAILED'
  | 'QUOTE_UNAVAILABLE'
  | 'EMAIL_NOT_VERIFIED'
  | 'VERIFICATION_CODE_INVALID'
  | 'VERIFICATION_CODE_EXPIRED'
  | 'INTERNAL_ERROR';

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

// ---------------------------------------------------------------- accounts

export interface UserView {
  id: string;
  email: string;
  displayName: string;
  createdAt: number;
  /** The address was confirmed with a code from the e-mail. */
  emailVerified: boolean;
  /** This server requires confirmation and it has not happened yet: AI is closed until then. */
  emailVerificationRequired: boolean;
}

/**
 * Favourite coins («Избранное»), shared across devices: GET /v1/watchlist, POST /v1/watchlist {coinId},
 * DELETE /v1/watchlist/{coinId}. Ids are CoinGecko ids, in the order they were added.
 */
export interface WatchlistView {
  coinIds: string[];
  max: number;
}

/** POST /v1/watchlist/import {coinIds}: a list kept on the device before Phase 4, merged into the account. */
export interface WatchlistImportResult extends WatchlistView {
  imported: number;
  /** Coins that did not fit under `max`. */
  skipped: number;
}

/** GET /v1/auth/email, POST /v1/auth/email/verify, POST /v1/auth/email/resend. */
export interface EmailVerificationView {
  verified: boolean;
  /** When a new code may be requested; 0 = now. */
  resendAvailableAt: number;
  /** Expiry of the last code sent; null when there is none. */
  codeExpiresAt: number | null;
  /** false: the e-mail could not be sent, offer «send again». */
  delivered: boolean;
}

/** Every setting changes real behaviour; there are no decorative switches. */
export interface UserSettings {
  /** Hide amounts on Dashboard, Portfolio and Trading. */
  hideBalances: boolean;
  /** Ask for confirmation before a demo order is sent. */
  confirmOrders: boolean;
  /** Create a notification when a demo order is filled. */
  notifyOrderFills: boolean;
  /** Show new notifications as system notifications on the device (while the app runs). */
  deviceNotifications: boolean;
  /** Phase 11: notify about sharp moves of the VeltriX pairs (server check every few minutes). */
  notifyMarketMoves: boolean;
}

export interface SessionView {
  /** Send as `Authorization: Bearer <token>`. Store it in secure storage on the device. */
  token: string;
  expiresAt: number;
}

export interface AuthResult {
  user: UserView;
  session: SessionView;
  /** Present after registration when the server requires e-mail confirmation. */
  verification?: EmailVerificationView;
}

export interface RegisterRequest {
  email: string;
  /** 8-128 characters, at least one letter and one digit. */
  password: string;
  displayName?: string;
}

export interface LoginRequest {
  email: string;
  password: string;
}

export interface MeView {
  user: UserView;
  settings: UserSettings;
  /** Final release: staff roles of this account (empty for everybody else). */
  roles?: StaffRole[];
}

/** Final release: staff roles. support — tickets; moderator — community; admin — everything. */
export type StaffRole = 'support' | 'moderator' | 'admin';

export interface ChangePasswordRequest {
  currentPassword: string;
  newPassword: string;
}

export interface DeleteAccountRequest {
  password: string;
}

// ---------------------------------------------------------------- market data

export interface PublicLevel {
  price: string;
  size: string;
}

/** Exchange prices, exactly as received (never modified). */
export interface QuoteSource {
  name: 'bybit';
  market: 'spot';
  bid: string;
  ask: string;
  bidSize: string;
  askSize: string;
  /** Exchange timestamp of the update. */
  exchangeTimestamp: number;
  /** When VeltriX received it. */
  receivedAt: number;
  updateId: number;
}

/** How the VeltriX price was derived from the source price. Shown to the user for transparency. */
export interface QuoteSpread {
  bidPercent: string;
  askPercent: string;
  /** rawBid - bid (always >= 0). */
  bidMarkup: string;
  /** ask - rawAsk (always >= 0). */
  askMarkup: string;
  /** Spread of the raw market (rawAsk - rawBid) and of the VeltriX quote (ask - bid). */
  rawSpread: string;
  rawSpreadPercent: string;
  totalSpread: string;
  totalSpreadPercent: string;
  tickSize: string;
  rounding: 'bid rounded down, ask rounded up, to tick size';
}

export interface VeltrixQuote {
  symbol: string;
  /** Price at which the user SELLS. */
  bid: string;
  /** Price at which the user BUYS. */
  ask: string;
  source: QuoteSource;
  spread: QuoteSpread;
  /** Age of the source data when the quote was produced. */
  ageMs: number;
  timestamp: number;
  /** Human-readable explanation of the spread, safe to show in the UI. */
  disclosure: string;
}

export interface OrderBookView {
  symbol: string;
  depth: number;
  updateId: number;
  timestamp: number;
  /** VeltriX prices (spread applied). Orders in DEMO mode are filled against these levels. */
  quote: { bids: PublicLevel[]; asks: PublicLevel[] };
  /** Raw exchange levels, for transparency. */
  source: { bids: PublicLevel[]; asks: PublicLevel[] };
}

export interface MarketStatusView {
  symbol: string;
  status: MarketStatus;
  /** Age of the last order book update, or null if there is no data. */
  ageMs: number | null;
  staleAfterMs: number;
  reconnects: number;
  resyncs: number;
  serverTime: number;
}

export interface TradingPairView {
  symbol: string;
  baseAsset: string;
  quoteAsset: string;
  /** CoinGecko id of the base asset; link coin pages to pairs by this id, never by ticker. null = no coin page. */
  coinId: string | null;
  tickSize: string;
  quantityStep: string;
  minQuantity: string;
  /** exchange = Bybit public instrument rules; config = server fallback (exchange rules not loaded yet). */
  rulesSource: 'exchange' | 'config';
}

export interface PublicConfig {
  apiVersion: 1;
  /** simulated = local imitations of the exchanges (development only). The app must show a banner. */
  dataMode: 'live' | 'simulated';
  quoteAsset: string;
  defaultSymbol: string;
  pairs: TradingPairView[];
  spread: { bidPercent: string; askPercent: string };
  demo: {
    mode: DemoMode;
    feePercent: string;
    feeAsset: string;
    minNotional: string;
    maxNotional: string;
    defaultMaxSlippagePercent: string;
    maxSlippagePercentLimit: string;
    initialQuoteBalance: string;
  };
  features: {
    aiAssistant: boolean;
    aiSupport: boolean;
    supportTickets: boolean;
    supportEmail: string | null;
    /** Final release: maintenance mode — new orders, account resets and registrations wait. Optional for older servers. */
    maintenance?: boolean;
    registration?: boolean;
    community?: boolean;
    futures?: boolean;
  };
  /** CoinGecko gateway prefix: GET {prefix}/coins/markets?... returns CoinGecko's JSON unchanged. */
  marketDataPath: '/v1/cg';
  serverTime: number;
}

// ---------------------------------------------------------------- demo trading

export interface DemoBalance {
  asset: string;
  /** Available for new orders. */
  free: string;
  /** Reserved by open limit orders (Phase 5); returned on cancel. free + locked = total. */
  locked: string;
}

export interface DemoAccount {
  mode: DemoMode;
  accountId: string;
  quoteAsset: string;
  initialBalance: string;
  balances: DemoBalance[];
  createdAt: number;
  resetAt: number | null;
}

/** One execution against one order book level. */
export interface DemoTrade {
  tradeId: string;
  orderId: string;
  mode: DemoMode;
  symbol: string;
  side: OrderSide;
  quantity: string;
  /** VeltriX execution price (spread applied). */
  price: string;
  /** Raw exchange price of the level that was consumed. */
  marketPrice: string;
  notional: string;
  /** What the spread cost the user on this fill, in quote currency. */
  spreadCost: string;
  createdAt: number;
}

export interface DemoOrder {
  orderId: string;
  clientOrderId: string;
  mode: DemoMode;
  symbol: string;
  baseAsset: string;
  quoteAsset: string;
  side: OrderSide;
  type: OrderType;
  /** LIMIT/STOP_LIMIT: the worst VeltriX price the order accepts (BUY: at most, SELL: at least).
   *  STOP_MARKET/TAKE_PROFIT: the slippage bound computed from the stop price. */
  limitPrice: string | null;
  /** Conditional orders: the trigger price. */
  stopPrice?: string | null;
  /** Conditional orders: UP = triggers when the price rises to stopPrice, DOWN = when it falls to it. */
  trigger?: 'UP' | 'DOWN' | null;
  /** false while a conditional order waits for its trigger; true for every other order. */
  triggered?: boolean;
  triggeredAt?: number | null;
  /** Both legs of one OCO carry the same id. */
  ocoGroupId?: string | null;
  /** LIMIT orders (final release): good till this time (ms); null = good till cancelled. */
  expiresAt?: number | null;
  /** true while a limit order waits for its price. Market orders are never open. */
  open: boolean;
  /** Reserved by this order right now (quote for BUY incl. fee, base for SELL); "0" when closed. */
  lockedAmount: string;
  lockedAsset: string;
  /** Last change (fill or cancel); equals createdAt for market orders. */
  updatedAt: number;
  /** Market orders are immediate-or-cancel: the unfilled rest is cancelled, never left open. */
  status: OrderStatus;
  rejectReason: RejectReason | null;
  requestedQuantity: string;
  filledQuantity: string;
  /** Cancelled part of a partially filled order (0 for FILLED). */
  remainingQuantity: string;
  averagePrice: string | null;
  notional: string;
  fee: string;
  feeAsset: string;
  spreadCost: string;
  /** Value of the filled quantity at raw exchange prices (for comparison). */
  marketNotional: string;
  /** Signed balance changes caused by this order. */
  baseDelta: string;
  quoteDelta: string;
  maxSlippagePercent: string;
  /** Market conditions at execution time. */
  executedQuote: { bid: string; ask: string; rawBid: string; rawAsk: string; updateId: number };
  note: string | null;
  fills: DemoTrade[];
  createdAt: number;
}

export interface PlaceOrderRequest {
  /** Idempotency key chosen by the client, 8-64 chars [A-Za-z0-9_-]. Unique per account. */
  clientOrderId: string;
  /** One of PublicConfig.pairs. Omitted = PublicConfig.defaultSymbol. */
  symbol?: string;
  side: OrderSide;
  /** Default MARKET. */
  type?: OrderType;
  /** Required for LIMIT and STOP_LIMIT, forbidden otherwise: a multiple of the pair's tick size. */
  limitPrice?: string;
  /** Required for STOP_MARKET, STOP_LIMIT and TAKE_PROFIT: the trigger price (a multiple of the tick size). */
  stopPrice?: string;
  /** Base-asset quantity as a decimal string. */
  quantity: string;
  /** Stop consuming levels whose price moved more than this from the best level. Optional. */
  maxSlippagePercent?: string;
}

/** OCO: a LIMIT leg at `limitPrice` and a stop leg at `stopPrice` (STOP_LIMIT when `stopLimitPrice` is
 *  given, STOP_MARKET otherwise). SELL: limitPrice above the price, stopPrice below; BUY: the reverse. */
export interface PlaceOcoRequest {
  clientOrderId: string;
  symbol?: string;
  side: OrderSide;
  quantity: string;
  limitPrice: string;
  stopPrice: string;
  stopLimitPrice?: string;
  maxSlippagePercent?: string;
}

export interface PlaceOcoResponse {
  ocoGroupId: string;
  /** [limit leg, stop leg] */
  orders: DemoOrder[];
  replayed: boolean;
  balances: DemoBalance[];
}

export interface PlaceOrderResponse {
  order: DemoOrder;
  /** true when this clientOrderId was already processed: nothing was executed again. */
  replayed: boolean;
  balances: DemoBalance[];
}

/** ORDER_LOCK / ORDER_UNLOCK move funds between free and reserved for a limit order (Phase 5). */
export type DemoLedgerKind = 'INITIAL_DEPOSIT' | 'RESET' | 'TRADE' | 'FEE' | 'ORDER_LOCK' | 'ORDER_UNLOCK' | 'FUTURES_MARGIN' | 'FUTURES_PNL';

/** One balance movement. The sum of `amount` per asset equals the balance. */
export interface DemoLedgerEntry {
  entryId: string;
  mode: DemoMode;
  kind: DemoLedgerKind;
  asset: string;
  /** Signed. */
  amount: string;
  balanceAfter: string;
  orderId: string | null;
  createdAt: number;
}

// ---------------------------------------------------------------- portfolio

export interface PortfolioPosition {
  asset: string;
  /** Pair used for the mark price, null if the asset is no longer traded. */
  symbol: string | null;
  quantity: string;
  /** What the position cost, buy fees included (average cost method). */
  costBasis: string;
  averageCost: string | null;
  /** VeltriX bid; null when there is no live quote. */
  markPrice: string | null;
  marketValue: string | null;
  unrealizedPnl: string | null;
  unrealizedPnlPercent: string | null;
  realizedPnl: string;
  priceStatus: 'live' | 'unavailable';
}

/** Phase 4: one slice of the DEMO account — an asset position or the free cash. */
export interface PortfolioAllocation {
  kind: 'asset' | 'cash';
  asset: string;
  /** CoinGecko id of the asset (shared identifier with Markets and the coin page); null for cash or unknown. */
  coinId: string | null;
  /** Value in the quote asset; null when the asset has no live price. */
  value: string | null;
  /** Share of the account value, %; null when the account value is unknown. */
  sharePercent: string | null;
}

export type PortfolioConcentration = 'none' | 'low' | 'moderate' | 'high' | 'unknown';

/**
 * Phase 4: analytics of the DEMO account from the same price snapshot as the portfolio.
 * Educational risk indicators of a simulation, not advice and not real holdings.
 */
export interface PortfolioAnalytics {
  /** false: some position has no live price; shares and risk figures are then null, never estimated. */
  complete: boolean;
  positions: number;
  investedPercent: string | null;
  cashPercent: string | null;
  largest: { asset: string; sharePercent: string | null } | null;
  /** Herfindahl–Hirschman index of the invested part, 0–10 000 (10 000 = one asset). */
  concentrationIndex: number | null;
  /** HHI thresholds: < 1500 low, 1500–2500 moderate, > 2500 high. */
  concentration: PortfolioConcentration;
  /** Unrealized P&L of open positions as % of their cost. */
  unrealizedPnlPercent: string | null;
  /** Largest first, cash last. */
  allocation: PortfolioAllocation[];
}

export interface DemoPortfolio {
  mode: DemoMode;
  quoteAsset: string;
  /** All quote currency of the account, including what open limit orders reserve. */
  cash: string;
  /** Part of `cash` reserved by open BUY limit orders (Phase 5). */
  cashLocked: string;
  initialBalance: string;
  positions: PortfolioPosition[];
  totals: {
    /** null when at least one position has no live price. */
    positionsValue: string | null;
    equity: string | null;
    costBasis: string;
    unrealizedPnl: string | null;
    realizedPnl: string;
    /** equity - initialBalance (since the account was opened or reset). */
    totalPnl: string | null;
    totalPnlPercent: string | null;
    feesPaid: string;
  };
  pricesComplete: boolean;
  /** Futures simulator: isolated margin held by open positions is part of `equity`; the PnL only when `pricesLive`. */
  futures?: { margin: string; unrealizedPnl: string | null; pricesLive: boolean };
  /** Positions are valued at the VeltriX bid: what selling now would pay, before fees. */
  valuation: 'VELTRIX_BID';
  /** Phase 4: allocation and risk indicators of the same snapshot. */
  analytics: PortfolioAnalytics;
  asOf: number;
}

/** Phase 4: value of the DEMO account by UTC day (GET /v1/portfolio/history). */
export interface PortfolioHistoryPoint {
  /** UTC day, YYYY-MM-DD. */
  day: string;
  /** Account value at the last snapshot of that day (all positions had a live price then). */
  equity: string;
  takenAt: number;
}

export interface PortfolioHistory {
  mode: DemoMode;
  quoteAsset: string;
  days: number;
  initialBalance: string;
  /** Oldest first. Days without a complete snapshot are absent (a gap), never filled in. */
  points: PortfolioHistoryPoint[];
  /** Change from the first to the last point, %; null with fewer than two points. */
  changePercent: string | null;
}

// ---------------------------------------------------------------- notifications and alerts

export type NotificationKind = 'order_filled' | 'price_alert' | 'security' | 'system';

export interface NotificationView {
  id: string;
  kind: NotificationKind;
  title: string;
  body: string;
  /** Navigation hints: orderId, symbol, alertId, coinId. */
  data: Record<string, string>;
  createdAt: number;
  readAt: number | null;
}

export interface NotificationList extends Page<NotificationView> {
  unreadCount: number;
}

export type AlertCondition = 'above' | 'below';

export interface PriceAlertView {
  id: string;
  /** CoinGecko coin id, e.g. "bitcoin". */
  coinId: string;
  symbol: string;
  name: string;
  image: string | null;
  /** CoinGecko vs_currency of the target, e.g. "usd". */
  currency: string;
  condition: AlertCondition;
  targetPrice: string;
  /** Phase 11: a «change by N %» alert — the percent and the price it was counted from (else null). */
  changePercent: string | null;
  basePrice: string | null;
  enabled: boolean;
  /** waiting = armed; triggered = fired, re-arms when the price moves 0.5% back. */
  status: 'waiting' | 'triggered';
  triggeredAt: number | null;
  triggeredPrice: string | null;
  lastPrice: string | null;
  lastCheckedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface CreateAlertRequest {
  coinId: string;
  symbol: string;
  name: string;
  image?: string | null;
  currency?: string;
  condition: AlertCondition;
  /** Either targetPrice, or changePercent (Phase 11): the server takes the current price and sets the
   *  target N % above (condition "above") or below ("below") it. */
  targetPrice?: string;
  changePercent?: string;
}

export interface UpdateAlertRequest {
  enabled?: boolean;
  condition?: AlertCondition;
  targetPrice?: string;
}

// ---------------------------------------------------------------- AI and support

export type AiProduct = 'assistant' | 'support';

export type AiUnavailableReason = 'NOT_CONFIGURED' | 'EMAIL_NOT_VERIFIED';

export interface AiStatus {
  /** EMAIL_NOT_VERIFIED: AI works on this server, but this account must confirm its e-mail first. */
  assistant: { available: boolean; reason: AiUnavailableReason | null };
  /** Without AI, Support still offers the help center (and tickets when enabled). */
  support: { available: boolean; reason: AiUnavailableReason | null; helpCenter: true };
  /** anthropic | openai_compatible; null = no provider configured on the server. */
  provider: string | null;
  /** Model id of the provider (not a secret); null without a provider. */
  model: string | null;
  /** true while the provider keeps failing: answers come from the help center until it recovers. */
  degraded: boolean;
  /** The provider's FREE daily quota is used up: answers come from the help center until it renews. */
  quotaExhausted: boolean;
  limits: { maxInputChars: number; dailyRequests: number; dailyTokens: number; usedRequests: number; usedTokens: number; requestsPerMinute: number };
}

export interface AiConversation {
  id: string;
  product: AiProduct;
  title: string;
  messageCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface AiMessageView {
  id: string;
  role: 'user' | 'assistant';
  /** As stored and sent: personal data (e-mail, phone, card, keys) replaced by placeholders. */
  content: string;
  /** ai = written by the AI provider; fallback = the AI did not answer, text built from help articles. */
  source: AiMessageSource;
  /** AI Support suggests handing the question to a person (create a support ticket). */
  escalate: boolean;
  /** Help articles the server gave the AI as reference for this answer, or quoted in a fallback answer. */
  articles: AiArticleRef[];
  /** Phase 4: the user's rating of this answer (assistant messages only); null = not rated. */
  feedback: AiFeedback | null;
  createdAt: number;
}

export type AiFeedback = 'up' | 'down';

export interface AiArticleRef {
  id: string;
  title: string;
}

export type AiMessageSource = 'ai' | 'fallback';

/** `details.limit` of a 429 AI_LIMIT_REACHED. */
export type AiLimitKind = 'USER_DAILY' | 'GLOBAL_DAILY' | 'USER_RATE' | 'USER_BUSY' | 'SERVER_BUSY' | 'CONVERSATION_FULL';

/** Why an answer came from the fallback instead of the AI provider. */
export type AiFallbackReason = 'TIMEOUT' | 'RATE_LIMITED' | 'AUTH' | 'BAD_REQUEST' | 'UNAVAILABLE' | 'INVALID_RESPONSE' | 'CIRCUIT_OPEN' | 'QUOTA_EXHAUSTED';

export interface AiConversationDetail extends AiConversation {
  messages: AiMessageView[];
}

export interface AiReply {
  userMessage: AiMessageView;
  reply: AiMessageView;
  /** true when something was hidden from the user's message before sending. */
  redacted: boolean;
  usage: { inputTokens: number; outputTokens: number };
  /** null when the AI answered; otherwise why the reply is a fallback (reply.source = 'fallback'). */
  fallbackReason: AiFallbackReason | null;
  /** true = this clientMessageId was already answered: the stored exchange is returned, nothing new goes to the AI. */
  replayed: boolean;
}

export interface HelpArticleSummary {
  id: string;
  title: string;
  category: string;
  excerpt: string;
}

export interface HelpArticle {
  id: string;
  title: string;
  category: string;
  tags: string[];
  body: string;
}

export type TicketCategory = 'account' | 'trading' | 'market_data' | 'bug' | 'other';

export type TicketStatus = 'forwarded' | 'pending' | 'failed';

/** POST /v1/support/classify: the category the server suggests for a support text. */
export interface SupportClassification {
  category: TicketCategory;
  label: string;
}

export interface SupportStatus {
  /** Tickets are always stored on the server (Phase 9). */
  ticketsEnabled: boolean;
  /** false = no helpdesk is connected (SUPPORT_WEBHOOK_URL): tickets wait «ожидает обработки», nobody answers yet. */
  operatorConnected: boolean;
  email: string | null;
  aiAvailable: boolean;
  helpCenter: true;
}

export interface SupportTicket {
  id: string;
  staffReply?: string;
  category: TicketCategory;
  subject: string;
  message: string;
  /**
   * forwarded = delivered to the support team; pending = stored, delivery is retried with growing
   * pauses; failed = the support system refused it or it could not be delivered for a day: write to
   * the support e-mail instead.
   */
  status: TicketStatus;
  createdAt: number;
  updatedAt: number;
}

// ---------------------------------------------------------------- WebSocket (/ws, public, read-only)

export type WsChannel = 'quote' | 'orderbook' | 'spot_market';

export interface IndependentSpotBook {
  symbol: string;
  sequence: string;
  bids: { price: string; quantity: string }[];
  asks: { price: string; quantity: string }[];
  serverTime: number;
}

export interface IndependentSpotTrade {
  id: string;
  symbol: string;
  sequence: string;
  price: string;
  quantity: string;
  takerSide: 'BUY' | 'SELL';
  executedAt: number;
}

export type IndependentSpotEvent =
  | ({ kind: 'trade' } & IndependentSpotTrade)
  | { kind: 'book'; symbol: string; sequence: string };

/** `symbol` defaults to PublicConfig.defaultSymbol. */
export type WsClientMessage =
  | { op: 'subscribe'; channel: 'quote'; symbol?: string }
  | { op: 'subscribe'; channel: 'orderbook'; symbol?: string; depth?: number }
  | { op: 'subscribe'; channel: 'spot_market'; symbol: string }
  | { op: 'unsubscribe'; channel: WsChannel; symbol?: string }
  | { op: 'ping' };

export type WsServerMessage =
  | { type: 'hello'; protocol: 2; symbols: string[]; defaultSymbol: string; serverTime: number }
  | { type: 'subscribed'; channel: WsChannel; symbol: string; depth?: number }
  | { type: 'unsubscribed'; channel: WsChannel; symbol: string }
  | { type: 'quote'; seq: number; data: VeltrixQuote }
  /** The data can not be trusted right now. Hide/grey out prices and disable trading buttons. */
  | { type: 'unavailable'; channel: WsChannel; symbol: string; reason: QuoteUnavailableReason; message: string; market: MarketStatus; serverTime: number }
  | { type: 'orderbook'; seq: number; data: OrderBookView }
  | { type: 'spot_market_snapshot'; data: IndependentSpotBook }
  | { type: 'spot_market_book'; data: IndependentSpotBook }
  | { type: 'spot_market_event'; previousSequence: string; data: IndependentSpotEvent }
  | { type: 'status'; data: MarketStatusView }
  | { type: 'pong'; serverTime: number }
  | { type: 'error'; code: string; message: string };

// ---------------------------------------------------------------- candles (Phase 5)

/** Candle periods offered by `GET /v1/market/candles`. */
export type CandleInterval = '1m' | '5m' | '15m' | '1h' | '4h' | '1d' | '1w';

/** One candle. Prices are decimal strings; `openTime` is the period start (ms, UTC). */
export interface MarketCandle {
  openTime: number;
  open: string;
  high: string;
  low: string;
  close: string;
  /** Traded base quantity in the period. */
  volume: string;
}

export interface MarketCandles {
  symbol: string;
  interval: CandleInterval;
  /** bybit = Bybit public market data; simulated = local imitation (development only). */
  source: 'bybit' | 'simulated';
  /** Always `exchange`: raw exchange trade prices, WITHOUT the VeltriX spread. */
  priceBasis: 'exchange';
  /** Oldest → newest (up to 200); the last candle is still open and changes. */
  candles: MarketCandle[];
  fetchedAt: number;
  /** true = the source failed and this is the last good copy (at most 30 min old). */
  stale: boolean;
}

// ---------------------------------------------------------------- 24h statistics and recent trades (Phase 5 M3)

/** 24-hour statistics of a pair at the exchange (raw exchange prices, no VeltriX spread). */
export interface MarketTicker24h {
  symbol: string;
  lastPrice: string;
  high24h: string;
  low24h: string;
  /** Base-asset volume over 24 h. */
  volume24h: string;
  /** Quote-asset turnover over 24 h. */
  turnover24h: string;
  /** Change of the last price over 24 h, % with 2 decimals (e.g. "-1.25"). */
  changePercent24h: string;
  source: 'bybit' | 'simulated';
  priceBasis: 'exchange';
  fetchedAt: number;
  stale: boolean;
}

/** One public trade at the exchange. These are other people's trades, never VeltriX DEMO orders. */
export interface MarketTrade {
  id: string;
  price: string;
  size: string;
  /** Taker side. */
  side: OrderSide;
  time: number;
}

export interface MarketTrades {
  symbol: string;
  /** Newest first, up to 30. */
  trades: MarketTrade[];
  source: 'bybit' | 'simulated';
  priceBasis: 'exchange';
  fetchedAt: number;
  stale: boolean;
}

// ---------------------------------------------------------------- Phase 11: performance and journal

/** One fill of a DEMO order, as the ledger recorded it. realizedPnl: the result of a SALE (average cost, fees included). */
export interface TradeEvent {
  orderId: string;
  symbol: string;
  asset: string;
  side: OrderSide;
  quantity: string;
  /** Average VeltriX price of this fill. */
  price: string;
  notional: string;
  fee: string;
  realizedPnl: string | null;
  at: number;
}

export interface PerformanceSummary {
  /** Orders that had at least one fill. */
  orders: number;
  buys: number;
  sells: number;
  /** Traded value in the quote asset (buys + sells). */
  volume: string;
  fees: string;
  realizedPnl: string;
  /** Sales that realized more than 0 / less than 0. */
  wins: number;
  losses: number;
  winRatePercent: string | null;
  averageWin: string | null;
  averageLoss: string | null;
  profitFactor: string | null;
  bestTrade: string | null;
  worstTrade: string | null;
}

export interface PairPerformance extends PerformanceSummary {
  symbol: string;
  bought: string;
  sold: string;
}

/** Money put into the DEMO account (DEMO money never leaves it). */
export interface FundingEntry {
  kind: 'INITIAL_DEPOSIT' | 'RESET';
  asset: string;
  amount: string;
  at: number;
}

/** GET /v1/portfolio/performance — computed from the server ledger only. */
export interface TradingPerformance {
  mode: DemoMode;
  totals: PerformanceSummary & { unrealizedPnl: string | null; totalPnl: string | null };
  pairs: PairPerformance[];
  /** Fees per UTC day for the last `days` days (days without fees are omitted). */
  feesByDay: { day: string; amount: string }[];
  funding: FundingEntry[];
  payoutsSupported: false;
  /** The latest 50 fills, newest first. */
  recentTrades: TradeEvent[];
  generatedAt: number;
}

/** A DEMO order with a fill, plus the trader's own notes. */
export interface JournalEntry {
  orderId: string;
  symbol: string;
  side: OrderSide;
  type: OrderType;
  status: OrderStatus;
  filledQuantity: string;
  averagePrice: string | null;
  notional: string;
  fee: string;
  /** Sum of the realized results of this order's sales; null for buys. */
  realizedPnl: string | null;
  createdAt: number;
  note: string | null;
  tags: string[];
  entryReason: string | null;
  exitReason: string | null;
  /** When the notes were last changed; null = no notes yet. */
  journalUpdatedAt: number | null;
}

/** PUT /v1/journal/{orderId}: omitted fields keep their value, null clears. */
export interface JournalUpdateRequest {
  note?: string | null;
  tags?: string[];
  entryReason?: string | null;
  exitReason?: string | null;
}

export interface JournalTagStats extends PerformanceSummary {
  tag: string;
}

/** GET /v1/journal/stats */
export interface JournalStats {
  byTag: JournalTagStats[];
  byPair: PairPerformance[];
  /** Orders with a fill / of them with notes. */
  entries: number;
  annotated: number;
}

// ---------------------------------------------------------------- Phase 11: market intelligence

export interface MarketAnomaly {
  kind: 'price_move' | 'volume_spike';
  direction: 'up' | 'down' | null;
  /** z-score of the move, or volume ÷ median volume. */
  value: string;
  text: string;
}

/** Figures of one VeltriX pair from Bybit data (raw exchange prices, no VeltriX spread); null = no data. */
export interface PairIntelligence {
  symbol: string;
  lastPrice: string | null;
  changePercent24h: string | null;
  high24h: string | null;
  low24h: string | null;
  volume24h: string | null;
  turnover24h: string | null;
  /** Daily volatility (σ of hourly log returns × √24), %, over 24 h / 7 d. */
  volatility24hPercent: string | null;
  volatility7dPercent: string | null;
  /** Where the last price is in the 24 h range, 0–100 %. */
  rangePosition24hPercent: string | null;
  move1hPercent: string | null;
  /** The last closed hour's return in σ of the previous hours. */
  moveZScore: string | null;
  /** The last closed hour's volume ÷ median of the 24 before it. */
  volumeRatio: string | null;
  anomalies: MarketAnomaly[];
  /** Closed 1 h candles used. */
  candles: number;
  tickerFetchedAt: number | null;
  candlesFetchedAt: number | null;
  /** true when any part is the last good copy after a failed refresh. */
  stale: boolean;
}

/** GET /v1/market/intelligence */
export interface MarketIntelligence {
  source: 'bybit' | 'simulated';
  priceBasis: 'exchange';
  pairs: PairIntelligence[];
  generatedAt: number;
}

// ---------------------------------------------------------------- Phase 12: price sources

/** live — fresh; stale — the last price is old; down — requests fail; connecting — no answer yet; unsupported — the venue does not list the pair. */
export type LiquiditySourceStatus = 'live' | 'stale' | 'down' | 'connecting' | 'unsupported';
/** ok — the execution price agrees with the venues; deviation — it differs by more than the limit; insufficient — not enough live venues to compare. */
export type LiquidityQuality = 'ok' | 'deviation' | 'insufficient';

export interface LiquiditySourceView {
  /** "execution" for the feed VeltriX fills DEMO orders on; a venue id otherwise. */
  readonly id: string;
  readonly name: string;
  /** Only the execution source is used for orders. Reference venues are shown for comparison. */
  readonly role: 'execution' | 'reference';
  /** The pair as that venue names it. */
  readonly venueSymbol: string | null;
  readonly status: LiquiditySourceStatus;
  /** Raw prices of that venue (no VeltriX spread). */
  readonly bid: string | null;
  readonly ask: string | null;
  readonly mid: string | null;
  /** (this venue's mid − execution mid) / execution mid × 100; null for the execution row or without live data. */
  readonly deviationPercent: string | null;
  readonly ageMs: number | null;
  /** Reference: smoothed request time. Execution: delay between the exchange's clock and arrival. */
  readonly latencyMs: number | null;
  /** Requests failed in a row (execution: reconnects of the stream). */
  readonly failures: number;
  readonly lastError: string | null;
}

export interface LiquidityView {
  readonly symbol: string;
  readonly baseAsset: string;
  readonly quoteAsset: string;
  /** The execution source first, then the reference venues. */
  readonly sources: readonly LiquiditySourceView[];
  /** Median of the live reference venues' mid prices and how many took part. */
  readonly consensus: { readonly mid: string | null; readonly sources: number };
  /** (execution mid − consensus) / consensus × 100. */
  readonly executionDeviationPercent: string | null;
  readonly quality: LiquidityQuality;
  readonly maxDeviationPercent: string;
  readonly guard: 'off' | 'warn' | 'block';
  readonly updatedAt: number;
}

export interface LiquidityOverview {
  /** false — the comparison is switched off on this server. */
  readonly enabled: boolean;
  readonly pairs: readonly LiquidityView[];
  /** Always the same statement: where orders are filled and what the other prices are for. */
  readonly disclosure: string;
  readonly serverTime: number;
}

// ---------------------------------------------------------------- Final release: two-factor sign-in

/** GET /v1/me/mfa. */
export interface MfaStatusView {
  readonly enabled: boolean;
  readonly enabledAt: number | null;
  readonly recoveryCodesLeft: number;
}

/** POST /v1/me/mfa/setup {password}: the seed, shown once. Put it into an authenticator app. */
export interface MfaSetupView {
  /** Base32, for typing by hand. */
  readonly secret: string;
  /** otpauth:// link: opens the authenticator app directly. */
  readonly otpauthUri: string;
}

/** POST /v1/me/mfa/enable {code}: one-time recovery codes, shown once. */
export interface MfaEnabledView {
  readonly recoveryCodes: readonly string[];
}

/** details of the MFA_REQUIRED error. */
export interface MfaChallengeView {
  readonly challenge: string;
  readonly expiresAt: number;
}

/** GET /v1/me/sessions: one signed-in device. The token itself is never returned. */
export interface DeviceSessionView {
  readonly id: string;
  /** What the device said it is (User-Agent or the app's name), cut to 80 characters. */
  readonly client: string;
  readonly createdAt: number;
  readonly lastUsedAt: number;
  readonly expiresAt: number;
  /** The session this request came with. */
  readonly current: boolean;
}

// ---------------------------------------------------------------- Final release: admin panel

export type StaffPermission = 'overview.read' | 'users.read' | 'users.email' | 'users.suspend' | 'users.sessions' | 'roles.manage' | 'tickets.read' | 'tickets.update' | 'community.moderate' | 'flags.manage' | 'security.read' | 'compliance' | 'finance.read';

export interface AdminMeView {
  readonly roles: readonly StaffRole[];
  readonly permissions: readonly StaffPermission[];
}

export interface AdminUserView {
  readonly id: string;
  /** Masked («an…@example.com») unless the role has users.email. */
  readonly email: string;
  readonly displayName: string;
  readonly createdAt: number;
  readonly emailVerified: boolean;
  readonly mfaEnabled: boolean;
  readonly suspendedAt: number | null;
  readonly roles: readonly StaffRole[];
  readonly sessions?: number;
  readonly openOrders?: number;
  readonly tickets?: number;
}

export type FeatureFlagKey = 'maintenance' | 'registration' | 'community' | 'futures' | 'ai';

export interface FeatureFlagView {
  readonly key: FeatureFlagKey;
  readonly enabled: boolean;
  readonly label: string;
  readonly updatedAt: number | null;
  readonly updatedBy: string | null;
}

export interface AdminTicketView {
  readonly id: string;
  readonly staffReply?: string;
  readonly userId: string;
  readonly email: string;
  readonly category: string;
  readonly subject: string;
  readonly message: string;
  /** Delivery to a helpdesk (forwarded / pending / failed). */
  readonly delivery: string;
  readonly progress: 'open' | 'in_progress' | 'resolved';
  readonly priority: 'low' | 'normal' | 'high' | 'urgent';
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface AdminOverview {
  readonly users: { total: number; new24h: number; suspended: number; withMfa: number };
  readonly sessions: { active: number };
  readonly trading: { openOrders: number; trades24h: number };
  readonly tickets: { open: number; urgent: number };
  readonly security: { failedLogins24h: number; deniedStaff24h: number };
  readonly markets?: readonly { symbol: string; status: string }[];
  readonly liquidity?: readonly { symbol: string; quality: string; sources: number }[];
  readonly books?: { ok: boolean; checkedAt: number } | null;
  readonly ai?: { assistant: boolean; support: boolean };
  readonly flags?: readonly { key: FeatureFlagKey; enabled: boolean }[];
  readonly serverTime: number;
}

export interface SecurityEventView {
  readonly seq: number;
  readonly at: number;
  readonly event: string;
  readonly userId: string | null;
  readonly ipHash: string | null;
  readonly details: Record<string, unknown>;
}

// ---------------------------------------------------------------- futures simulator (DEMO, virtual funds)

export type FuturesSide = 'LONG' | 'SHORT';
export type FuturesStatus = 'OPEN' | 'CLOSED' | 'LIQUIDATED';
export type FuturesRisk = 'LOW' | 'MEDIUM' | 'HIGH';
export type FuturesCloseReason = 'USER' | 'LIQUIDATION' | 'STOP_LOSS' | 'TAKE_PROFIT';

export interface FuturesPosition {
  readonly positionId: string;
  readonly mode: 'DEMO';
  readonly symbol: string;
  readonly side: FuturesSide;
  readonly leverage: number;
  readonly status: FuturesStatus;
  /** Remaining quantity of the base asset. */
  readonly quantity: string;
  readonly initialQuantity: string;
  readonly entryPrice: string;
  /** Entry price × remaining quantity. */
  readonly notional: string;
  /** Isolated margin still held by the position. */
  readonly margin: string;
  readonly initialMargin: string;
  readonly maintenanceMargin: string;
  readonly liquidationPrice: string;
  /** The price the position would close at now (bid for LONG, ask for SHORT); null while market data is not live. */
  readonly markPrice: string | null;
  readonly unrealizedPnl: string | null;
  /** maintenance / equity in %, 100 = liquidation; null without a live price. */
  readonly marginRatioPercent: string | null;
  readonly risk: FuturesRisk | null;
  readonly realizedPnl: string;
  /** Open and close fees paid so far. */
  readonly fees: string;
  readonly closePrice: string | null;
  readonly closeReason: FuturesCloseReason | null;
  /** Stop loss / take profit prices (decimal strings); null = not set. Kept on the closed position for the history. */
  readonly stopLoss: string | null;
  readonly takeProfit: string | null;
  /** Estimated result (PnL after the close fee, loss capped at the margin) if an OPEN position closes at its stop loss / take profit; null without one. */
  readonly stopLossPnl: string | null;
  readonly takeProfitPnl: string | null;
  readonly openedAt: number;
  readonly closedAt: number | null;
}

export interface FuturesLimits {
  readonly minLeverage: number;
  readonly maxLeverage: number;
  readonly maintenanceMarginPercent: string;
  readonly feePercent: string;
  readonly minNotional: string;
  readonly maxNotional: string;
  readonly maxOpenPositions: number;
  /** Total margin of the open positions may be at most this share (%) of the account's DEMO equity. */
  readonly maxMarginSharePercent: string;
  /** A maximum leverage below `maxLeverage` for some pairs (symbol → leverage). */
  readonly maxLeverageByPair: Readonly<Record<string, number>>;
  readonly quoteAsset: string;
}

export interface FuturesPreview {
  readonly symbol: string;
  readonly side: FuturesSide;
  readonly leverage: number;
  readonly entryPrice: string;
  readonly quantity: string;
  readonly notional: string;
  readonly initialMargin: string;
  readonly maintenanceMargin: string;
  readonly fee: string;
  readonly liquidationPrice: string;
  /** Margin plus the open fee. */
  readonly required: string;
  readonly available: string;
  readonly enoughFunds: boolean;
  /** The requested stop loss / take profit (echoed, null when not given) and the estimated result at each (PnL after the close fee). */
  readonly stopLoss: string | null;
  readonly takeProfit: string | null;
  readonly stopLossPnl: string | null;
  readonly takeProfitPnl: string | null;
}

export interface FuturesOpenRequest {
  readonly clientRequestId: string;
  readonly symbol: string;
  readonly side: FuturesSide;
  readonly leverage: number;
  /** Margin to commit, in the quote asset (decimal string). */
  readonly margin: string;
  /** Optional protective prices (decimal strings on the tick grid). */
  readonly stopLoss?: string;
  readonly takeProfit?: string;
}

/** Set / change / remove the stop loss and take profit of an open position. An omitted field stays as it is; null removes it. At least one field is required. */
export interface FuturesProtectRequest {
  readonly clientRequestId: string;
  readonly stopLoss?: string | null;
  readonly takeProfit?: string | null;
}

export interface FuturesProtectResponse {
  readonly position: FuturesPosition;
  readonly replayed: boolean;
}

export interface FuturesCloseRequest {
  readonly clientRequestId: string;
  /** Omit to close the whole position. */
  readonly quantity?: string;
}

export interface FuturesOpenResponse {
  readonly position: FuturesPosition;
  readonly fee: string;
  readonly available: string;
  readonly replayed: boolean;
}

export interface FuturesCloseResponse {
  readonly position: FuturesPosition;
  readonly closedQuantity: string;
  readonly closePrice: string;
  /** PnL of this close (after the cap at the margin). */
  readonly pnl: string;
  readonly fee: string;
  /** Credited to the free balance by this close. */
  readonly net: string;
  readonly liquidated: boolean;
  /** Why the position was closed when this close finished it (a partial close: null). */
  readonly closeReason: FuturesCloseReason | null;
  readonly available: string;
  readonly replayed: boolean;
}

// ------------------------------------------------------------------------------------------------
// Compliance (KYC/AML readiness). Live trading is not available; these describe the readiness checks.
// ------------------------------------------------------------------------------------------------

export type ComplianceKycStatus = 'NOT_STARTED' | 'PENDING' | 'APPROVED' | 'REJECTED' | 'EXPIRED';
export type ComplianceKycLevel = 'L1' | 'L2';
export type ComplianceAction = 'live.link_account' | 'live.trade_spot' | 'live.trade_derivatives';
/** Reasons a user may be shown. Anti-money-laundering reviews appear only as ACCOUNT_UNDER_REVIEW. */
export type CompliancePublicReason =
  | 'LIVE_TRADING_DISABLED'
  | 'USER_NOT_FOUND'
  | 'ACCOUNT_SUSPENDED'
  | 'KYC_NOT_STARTED'
  | 'KYC_PENDING'
  | 'KYC_REJECTED'
  | 'KYC_EXPIRED'
  | 'KYC_LEVEL_INSUFFICIENT'
  | 'AGE_NOT_VERIFIED'
  | 'JURISDICTION_UNKNOWN'
  | 'JURISDICTION_NOT_ALLOWED'
  | 'JURISDICTION_DENIED'
  | 'GEO_IP_DENIED'
  | 'GEO_IP_LOOKUP_FAILED'
  | 'MONITORING_NOT_CONFIGURED'
  | 'CONSENT_MISSING'
  | 'CONSENT_OUTDATED'
  | 'ACCOUNT_UNDER_REVIEW';

export interface ComplianceDocumentView {
  readonly key: 'terms' | 'privacy' | 'risk_disclosure' | 'derivatives_risk';
  readonly version: string;
  readonly title: string;
  /** false: the text has not been approved by a lawyer. */
  readonly legalReviewed: boolean;
  readonly accepted: boolean;
  readonly acceptedAt: number | null;
  /** An earlier version was accepted; accept the current one again. */
  readonly outdated: boolean;
}

export interface ComplianceStatusView {
  readonly liveEnabled: boolean;
  readonly kyc: { readonly status: ComplianceKycStatus; readonly level: ComplianceKycLevel | null; readonly expiresAt: number | null; readonly providerAvailable: boolean };
  readonly consents: readonly ComplianceDocumentView[];
  readonly actions: Readonly<Record<ComplianceAction, { readonly allowed: true } | { readonly allowed: false; readonly reasons: readonly CompliancePublicReason[] }>>;
}

export interface ComplianceCaseView {
  readonly id: string;
  readonly userId: string;
  readonly kind: 'SANCTIONS_REVIEW' | 'MONITORING_ALERT' | 'MANUAL_REVIEW';
  readonly status: 'OPEN' | 'CLEARED' | 'CONFIRMED';
  readonly reasonCodes: readonly string[];
  readonly openedAt: number;
  readonly decidedAt: number | null;
  readonly decisionReasonCode: string | null;
}

/** `error.details.reason` values the compliance routes use. */
export type ComplianceErrorReason =
  | 'VERSION_MISMATCH'
  | 'UNKNOWN_DOCUMENT'
  | 'SELF_REVIEW'
  | 'CASE_ALREADY_DECIDED'
  | 'KYC_ALREADY_PENDING'
  | 'KYC_ALREADY_APPROVED'
  | 'KYC_PROVIDER_NOT_CONFIGURED'
  | 'ILLEGAL_TRANSITION'
  | 'STALE_TIMESTAMP'
  | 'MALFORMED_PAYLOAD';

/** The reason a staff member gives for a case decision: a code, never free text. */
export type ComplianceDecisionReasonCode = 'FALSE_POSITIVE' | 'WITHIN_EXPECTED_ACTIVITY' | 'VERIFIED_BY_OTHER_MEANS' | 'CONFIRMED_SANCTIONS_MATCH' | 'SUSPICIOUS_ACTIVITY' | 'POLICY_VIOLATION' | 'OTHER';

/** `error.details.reason` values returned by the community routes (code INVALID_REQUEST, FORBIDDEN or RATE_LIMITED). */
export type CommunityErrorReason =
  | 'PROFILE_REQUIRED'
  | 'NAME_TAKEN'
  | 'NAME_RESERVED'
  | 'DUPLICATE_CONTENT'
  | 'ALREADY_REPORTED'
  | 'ALREADY_RESOLVED'
  | 'SELF'
  | 'STAFF'
  | 'MUTED'
  | 'NEW_ACCOUNT'
  | 'NOT_OWNER'
  | 'TOO_MANY_LINKS'
  | 'RULES_PROFIT_PROMISE'
  | 'RULES_SIGNALS'
  | 'RULES_SOLICITATION'
  | 'DAILY_LIMIT'
  | 'RATE_LIMITED';
