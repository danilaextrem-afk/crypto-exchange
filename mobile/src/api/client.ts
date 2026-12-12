import { parseSandboxInstrument } from './independentFutures.ts';
import { parseSpotAccountingReport, validAccountingSymbol } from './spotAccountingEvidence.ts';
import type { SpotAccountingReport } from './spotAccountingEvidence.ts';
import { parseSpotPortfolioHistory } from './spotPortfolioHistory.ts';
import type { IndependentSpotPortfolioHistoryData } from './spotPortfolioHistory.ts';
import { parseSpotCandles, SPOT_CANDLE_INTERVALS, SPOT_CANDLE_LIMIT } from './spotCandles.ts';
import type { SpotCandleInterval } from './spotCandles.ts';
import type { SpotLimit } from './spotLimit.ts';
/**
 * Typed client for the VeltriX 1.0 API. One implementation for the whole app; every screen goes
 * through it. No React Native imports: tested in Node against the real backend
 * (backend/tests/mobile-client.test.ts).
 *
 * Error model: everything that can fail throws ApiError with a stable `code` (server codes plus
 * NETWORK / TIMEOUT / BAD_RESPONSE / NOT_CONFIGURED); `describeError` turns it into Russian text
 * for the screen. A 401 UNAUTHORIZED on a signed-in call clears the stored session and calls
 * `onSessionExpired`, so the app returns to the sign-in screen instead of failing silently.
 */
import { independentSpotSequence, parseIndependentSpotBalances, parseIndependentSpotOrders, parseIndependentSpotAccountView, parseIndependentSpotExecutions, validSpotExecutionFilter } from './independentSpotAccount.ts';
import type { IndependentSpotBalance, IndependentSpotOrderPage, IndependentSpotAccountView, IndependentSpotExecutionPage, IndependentSpotExecutionFilter } from './independentSpotAccount.ts';
import { parseSpotTradePage, parseIndependentSpotBook, parseIndependentSpotMarkets } from './independentSpot.ts';
import type { IndependentSpotBook, IndependentSpotMarket } from './independentSpot.ts';
import type {
  AdminMeView,
  AdminOverview,
  AdminTicketView,
  AdminUserView,
  AiConversation,
  AiConversationDetail,
  AiFeedback,
  AiProduct,
  AiReply,
  AiStatus,
  ApiErrorBody,
  ApiErrorCode,
  AuthResult,
  CandleInterval,
  CreateAlertRequest,
  DemoAccount,
  DemoBalance,
  DemoLedgerEntry,
  DemoOrder,
  DemoPortfolio,
  DemoTrade,
  DeviceSessionView,
  EmailVerificationView,
  FeatureFlagKey,
  FuturesCloseRequest,
  FuturesCloseResponse,
  FuturesLimits,
  FuturesOpenRequest,
  FuturesOpenResponse,
  FuturesPosition,
  FuturesPreview,
  FuturesProtectRequest,
  FuturesProtectResponse,
  FuturesSide,
  FeatureFlagView,
  HelpArticle,
  HelpArticleSummary,
  JournalEntry,
  JournalStats,
  JournalUpdateRequest,
  LiquidityOverview,
  MarketCandles,
  MarketIntelligence,
  MarketTicker24h,
  MarketTrades,
  MeView,
  MfaEnabledView,
  MfaSetupView,
  MfaStatusView,
  NotificationList,
  OrderBookView,
  Page,
  PlaceOcoRequest,
  PlaceOcoResponse,
  PlaceOrderRequest,
  PlaceOrderResponse,
  PortfolioHistory,
  PriceAlertView,
  PublicConfig,
  SecurityEventView,
  StaffRole,
  SupportClassification,
  SupportStatus,
  SupportTicket,
  TicketCategory,
  TradingPerformance,
  UpdateAlertRequest,
  UserSettings,
  UserView,
  VeltrixQuote,
  WatchlistImportResult,
  WatchlistView,
} from './contracts';

import type { PasskeyAssertionJson, PasskeyCreationOptionsJson, PasskeyListView, PasskeyRegistrationJson, PasskeyRequestOptionsJson, PasskeyView } from './passkeyTypes';

export type ClientErrorCode = ApiErrorCode | 'NETWORK' | 'TIMEOUT' | 'BAD_RESPONSE' | 'NOT_CONFIGURED';

export class ApiError extends Error {
  readonly code: ClientErrorCode;
  /** HTTP status, 0 when the server was not reached. */
  readonly status: number;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: ClientErrorCode, message: string, status: number, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.details = details;
  }

  /** The server was not reached at all (offline, DNS, timeout): show the offline state. */
  get isOffline(): boolean {
    return this.code === 'NETWORK' || this.code === 'TIMEOUT';
  }
}

/** Where the session token lives. In the app: the device's secure storage. */
export interface TokenStore {
  load(): Promise<string | null>;
  save(token: string): Promise<void>;
  clear(): Promise<void>;
}

export function createMemoryTokenStore(initial: string | null = null): TokenStore {
  let token = initial;
  return {
    load: async () => token,
    save: async (value) => {
      token = value;
    },
    clear: async () => {
      token = null;
    },
  };
}

export interface VeltrixApiOptions {
  /** e.g. https://api.example.com (no trailing "/"); null = not configured. */
  readonly baseUrl: string | null;
  readonly tokens: TokenStore;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly onSessionExpired?: () => void;
  /** Sent as X-VeltriX-Client, shown in the list of sessions. */
  readonly clientName?: string;
}

/** Idempotency key for an order: a retry after a lost answer can never execute twice. */
export function newClientOrderId(now: number = Date.now(), random: () => number = Math.random): string {
  const part = () => Math.floor(random() * 0xffffffff).toString(36).padStart(7, '0');
  return `vx-${now.toString(36)}-${part()}${part()}`;
}

const MESSAGES: Partial<Record<ClientErrorCode, string>> = {
  NETWORK: 'Нет связи с сервером VeltriX. Проверьте интернет.',
  TIMEOUT: 'Сервер VeltriX не ответил вовремя. Попробуйте ещё раз.',
  BAD_RESPONSE: 'Сервер прислал непонятный ответ.',
  NOT_CONFIGURED: 'Адрес сервера VeltriX не задан (EXPO_PUBLIC_VELTRIX_API_URL).',
  RATE_LIMITED: 'Слишком много запросов. Подождите немного.',
  MARKET_DATA_UNAVAILABLE: 'Рыночные данные сейчас недоступны — заявка не принята.',
  MFA_SETUP_REQUIRED: 'Для работы в панели администратора включите двухфакторный вход: Настройки → Безопасность входа.',
  PRICE_CHECK_FAILED: 'Цена пары расходится с другими биржами больше допустимого — заявки по паре приостановлены до восстановления.',
  QUOTE_UNAVAILABLE: 'Котировка сейчас недоступна.',
  UPSTREAM_UNAVAILABLE: 'Источник рыночных данных временно недоступен.',
  UNAUTHORIZED: 'Сеанс завершён. Войдите снова.',
  IDEMPOTENCY_CONFLICT: 'Эта заявка уже была отправлена с другими параметрами.',
  AI_UNAVAILABLE: 'AI сейчас недоступен.',
  EMAIL_NOT_VERIFIED: 'Подтвердите почту, чтобы пользоваться AI.',
  INTERNAL_ERROR: 'Ошибка на сервере. Попробуйте позже.',
};

/** The account session is valid, but the staff action requires a verified factor on this session. */
export function isStaffReauthenticationRequired(error: unknown): boolean {
  return error instanceof ApiError && error.status === 403 && error.code === 'FORBIDDEN' &&
    error.details?.reason === 'STRONG_AUTH_REQUIRED';
}

/** Human-readable text for the screen. Server messages for validation errors are already Russian or precise. */
export function describeError(error: unknown): string {
  if (isStaffReauthenticationRequired(error)) {
    return 'Войдите снова с кодом из приложения-аутентификатора. В веб-версии можно использовать ключ доступа, если он настроен.';
  }
  if (error instanceof ApiError) return MESSAGES[error.code] ?? error.message;
  return 'Что-то пошло не так. Попробуйте ещё раз.';
}

function isErrorBody(value: unknown): value is ApiErrorBody {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as { ok?: unknown; error?: unknown };
  return record.ok === false && typeof record.error === 'object' && record.error !== null;
}

const capabilities = ['spot', 'futures', 'funding', 'deposits', 'withdrawals', 'transfers'] as const;

export type ExchangeCapability = typeof capabilities[number];
type CapabilityStatus = { state: 'CLOSED'; reason: string } | { state: 'AVAILABLE'; reason: null };
export type ExchangeAvailability = Readonly<Record<ExchangeCapability, CapabilityStatus | null>> & { readonly futuresInstrumentsAvailable?: true };

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function parseCapability(value: unknown): CapabilityStatus | null {
  const entry = record(value);
  if (entry?.state === 'AVAILABLE' && entry.reason === null) return { state: 'AVAILABLE', reason: null };
  if (entry?.state === 'CLOSED' && typeof entry.reason === 'string' && entry.reason.trim()) {
    return { state: 'CLOSED', reason: entry.reason };
  }
  return null;
}

export function parseExchangeAvailability(value: unknown): ExchangeAvailability | null {
  const envelope = record(value);
  if (envelope?.version !== 1) return null;
  const entries = record(envelope.capabilities);
  if (entries === null) return null;
  const result = {} as Record<ExchangeCapability, CapabilityStatus | null>;
  for (const capability of capabilities) result[capability] = parseCapability(entries[capability]);
  return envelope.futuresInstrumentsAvailable === true ? { ...result, futuresInstrumentsAvailable: true } : result;
}

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';

interface CallOptions {
  readonly body?: unknown;
  /** Default true: send the session token. */
  readonly auth?: boolean;
  readonly signal?: AbortSignal;
  /** Overrides the client timeout for one call (AI answers may take longer). */
  readonly timeoutMs?: number;
  /** Phase 11: return the response text as is (CSV export). */
  readonly raw?: boolean;
  /** Exact auth generation for private sandbox reads, including cookie-backed sign-ins. */
  readonly sessionVersion?: number;
}

export interface ListQuery {
  readonly limit?: number;
  readonly before?: string | null;
  readonly symbol?: string | null;
}

function query(params: Record<string, string | number | boolean | null | undefined>): string {
  const parts = Object.entries(params)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  return parts.length === 0 ? '' : `?${parts.join('&')}`;
}

/** What the server returns to the website instead of a token (the real one is in an HttpOnly cookie). */
export const WEB_COOKIE_SESSION = 'cookie';

/** Reply language of AI Assistant and AI Support (RU/EN switch); auto = the language of the question. */
export type AiLanguage = 'ru' | 'en' | 'auto';

export class VeltrixApi {
  private readonly options: VeltrixApiOptions;
  private readonly fetchImpl: typeof fetch;
  private token: string | null | undefined = undefined;
  private sessionVersion = 0;

  constructor(options: VeltrixApiOptions) {
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  get configured(): boolean {
    return this.options.baseUrl !== null;
  }

  async hasSession(): Promise<boolean> {
    return (await this.currentToken()) !== null;
  }

  // ------------------------------------------------------------ accounts

  async register(email: string, password: string, displayName?: string): Promise<AuthResult> {
    const result = await this.call<AuthResult>('POST', '/v1/auth/register', { auth: false, body: { email, password, ...(displayName ? { displayName } : {}) } });
    await this.storeToken(result.session.token);
    return result;
  }

  async login(email: string, password: string): Promise<AuthResult> {
    const result = await this.call<AuthResult>('POST', '/v1/auth/login', { auth: false, body: { email, password } });
    await this.storeToken(result.session.token);
    return result;
  }

  /** Final release: the second step of a sign-in with two-factor protection. */
  async loginMfa(challenge: string, code: string): Promise<AuthResult> {
    const result = await this.call<AuthResult>('POST', '/v1/auth/mfa', { auth: false, body: { challenge, code } });
    await this.storeToken(result.session.token);
    return result;
  }

  mfaStatus(): Promise<MfaStatusView> {
    return this.call<MfaStatusView>('GET', '/v1/me/mfa');
  }

  mfaSetup(password: string): Promise<MfaSetupView> {
    return this.call<MfaSetupView>('POST', '/v1/me/mfa/setup', { body: { password } });
  }

  mfaEnable(code: string): Promise<MfaEnabledView> {
    return this.call<MfaEnabledView>('POST', '/v1/me/mfa/enable', { body: { code } });
  }

  mfaDisable(password: string, code: string): Promise<MfaStatusView> {
    return this.call<MfaStatusView>('POST', '/v1/me/mfa/disable', { body: { password, code } });
  }

  async sessions(): Promise<DeviceSessionView[]> {
    return (await this.call<{ sessions: DeviceSessionView[] }>('GET', '/v1/me/sessions')).sessions;
  }

  /** Ends a session; ending the current one signs this device out. */
  async revokeSession(id: string): Promise<{ current: boolean }> {
    const result = await this.call<{ revoked: boolean; current: boolean }>('DELETE', `/v1/me/sessions/${encodeURIComponent(id)}`);
    if (result.current) await this.storeToken(null);
    return { current: result.current };
  }

  // ---------------------------------------------------------------- Final release: admin panel

  adminMe(): Promise<AdminMeView> {
    return this.call<AdminMeView>('GET', '/v1/admin/me');
  }

  adminOverview(): Promise<AdminOverview> {
    return this.call<AdminOverview>('GET', '/v1/admin/overview');
  }

  async adminUsers(q: string): Promise<AdminUserView[]> {
    return (await this.call<{ items: AdminUserView[] }>('GET', `/v1/admin/users?q=${encodeURIComponent(q)}&limit=50`)).items;
  }

  adminUser(id: string): Promise<AdminUserView> {
    return this.call<AdminUserView>('GET', `/v1/admin/users/${encodeURIComponent(id)}`);
  }

  adminSuspend(id: string, password: string, reason: string): Promise<AdminUserView> {
    return this.call<AdminUserView>('POST', `/v1/admin/users/${encodeURIComponent(id)}/suspend`, { body: { password, reason } });
  }

  adminRestore(id: string, password: string): Promise<AdminUserView> {
    return this.call<AdminUserView>('POST', `/v1/admin/users/${encodeURIComponent(id)}/restore`, { body: { password } });
  }

  async adminEndSessions(id: string, password: string): Promise<number> {
    return (await this.call<{ ended: number }>('POST', `/v1/admin/users/${encodeURIComponent(id)}/sessions/revoke`, { body: { password } })).ended;
  }

  async adminSetRoles(id: string, roles: readonly StaffRole[], password: string): Promise<StaffRole[]> {
    return (await this.call<{ roles: StaffRole[] }>('PATCH', `/v1/admin/users/${encodeURIComponent(id)}/roles`, { body: { roles, password } })).roles;
  }

  async adminFlags(): Promise<FeatureFlagView[]> {
    return (await this.call<{ items: FeatureFlagView[] }>('GET', '/v1/admin/flags')).items;
  }

  async adminSetFlag(key: FeatureFlagKey, enabled: boolean, password: string): Promise<FeatureFlagView[]> {
    return (await this.call<{ items: FeatureFlagView[] }>('PATCH', `/v1/admin/flags/${key}`, { body: { enabled, password } })).items;
  }

  async adminTickets(progress: AdminTicketView['progress'] | null): Promise<AdminTicketView[]> {
    return (await this.call<{ items: AdminTicketView[] }>('GET', `/v1/admin/tickets${progress === null ? '' : `?progress=${progress}`}`)).items;
  }

  async adminUpdateTicket(id: string, change: { progress?: AdminTicketView['progress']; priority?: AdminTicketView['priority']; reply?: string }): Promise<void> {
    await this.call('PATCH', `/v1/admin/tickets/${encodeURIComponent(id)}`, { body: change });
  }

  async adminSecurityEvents(event: string | null): Promise<SecurityEventView[]> {
    return (await this.call<{ items: SecurityEventView[] }>('GET', `/v1/admin/security-events?limit=100${event === null ? '' : `&event=${encodeURIComponent(event)}`}`)).items;
  }

  /** Always forgets the local session, even if the server can not be reached. */
  async logout(): Promise<void> {
    try {
      if (await this.hasSession()) await this.call('POST', '/v1/auth/logout');
    } finally {
      await this.storeToken(null);
    }
  }

  async logoutAll(): Promise<number> {
    try {
      return (await this.call<{ revokedSessions: number }>('POST', '/v1/auth/logout-all')).revokedSessions;
    } finally {
      await this.storeToken(null);
    }
  }

  me(): Promise<MeView> {
    return this.call<MeView>('GET', '/v1/me');
  }

  async updateProfile(displayName: string): Promise<UserView> {
    return (await this.call<{ user: UserView }>('PATCH', '/v1/me', { body: { displayName } })).user;
  }

  async updateSettings(patch: Partial<UserSettings>): Promise<UserSettings> {
    return (await this.call<{ settings: UserSettings }>('PATCH', '/v1/me/settings', { body: patch })).settings;
  }

  async changePassword(currentPassword: string, newPassword: string): Promise<void> {
    await this.call('POST', '/v1/me/password', { body: { currentPassword, newPassword } });
  }

  async deleteAccount(password: string): Promise<void> {
    await this.call('POST', '/v1/me/delete', { body: { password } });
    await this.storeToken(null);
  }

  // ------------------------------------------------------------ market (public)

  async exchangeAvailability(signal?: AbortSignal): Promise<ExchangeAvailability> {
    const data = await this.call<unknown>('GET', '/v1/exchange/availability', { auth: false, signal });
    const availability = parseExchangeAvailability(data);
    if (availability === null) throw new ApiError('BAD_RESPONSE', 'Неверный формат статуса рынков VeltriX.', 200);
    return availability;
  }

  async sandboxFuturesInstrument(signal: AbortSignal) {
    if (!this.sandboxOrderEntryEnabled) throw new ApiError('NOT_CONFIGURED', 'Требуется локальная тестовая среда.', 0);
    const response = await this.call<unknown>('GET', '/v1/exchange/futures/instruments', {
      signal, sessionVersion: this.sessionVersion,
    });
    const instrument = parseSandboxInstrument(response);
    if (!instrument) throw new ApiError('BAD_RESPONSE', 'Некорректные параметры контракта.', 200);
    return instrument;
  }

  async independentSpotMarkets(signal?: AbortSignal): Promise<IndependentSpotMarket[]> {
    const data = await this.call<unknown>('GET', '/v1/exchange/markets', { auth: false, signal });
    const markets = parseIndependentSpotMarkets(data);
    if (markets === null) throw new ApiError('BAD_RESPONSE', 'Неверный формат списка рынков VeltriX.', 200);
    return markets;
  }

  async independentSpotCandles(symbol: string, interval: SpotCandleInterval, signal?: AbortSignal) {
    if (!SPOT_CANDLE_INTERVALS.includes(interval)) throw new ApiError('BAD_RESPONSE', 'Неверный интервал свечей.', 0);
    const data = await this.call<unknown>('GET', `/v1/exchange/markets/${encodeURIComponent(symbol)}/candles${query({ interval, limit: SPOT_CANDLE_LIMIT })}`, { auth: false, signal });
    const candles = parseSpotCandles(data, symbol, interval);
    if (!candles) throw new ApiError('BAD_RESPONSE', 'Неверный формат свечей VeltriX.', 200);
    return candles;
  }

  async independentSpotTrades(symbol: string, limit: number, before: string | null, signal?: AbortSignal) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200 || (before !== null && !independentSpotSequence(before))) {
      throw new ApiError('BAD_RESPONSE', 'Неверная страница сделок.', 0);
    }
    const data = await this.call<unknown>('GET', `/v1/exchange/markets/${encodeURIComponent(symbol)}/trades${query({ limit, before })}`, { auth: false, signal });
    const rows = parseSpotTradePage(data, symbol, limit, before);
    if (!rows) throw new ApiError('BAD_RESPONSE', 'Неверный формат сделок VeltriX.', 200);
    return rows;
  }

  async independentSpotBook(symbol: string, signal?: AbortSignal): Promise<IndependentSpotBook> {
    const data = await this.call<unknown>('GET', `/v1/exchange/markets/${encodeURIComponent(symbol)}/book`, { auth: false, signal });
    const book = parseIndependentSpotBook(data, symbol);
    if (book === null) throw new ApiError('BAD_RESPONSE', 'Неверный формат стакана VeltriX.', 200);
    return book;
  }

  get sandboxOrderEntryEnabled(): boolean {
    return /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(this.options.baseUrl ?? '');
  }

  private async spotReceipt(path: string, signal: AbortSignal, body?: Record<string, unknown>) {
    if (!this.sandboxOrderEntryEnabled) throw new ApiError('NOT_CONFIGURED', 'Требуется локальный sandbox.', 0);
    const data = await this.call<{ sequence?: unknown; state?: unknown; result?: { reason?: unknown; orderId?: unknown } | null }>(
      body ? 'POST' : 'GET', path, { signal, sessionVersion: this.sessionVersion,
        ...(body ? { body } : {}) });
    if (data && independentSpotSequence(data.sequence)) {
      if (data.state === 'PENDING' && data.result === null) return { state: 'PENDING', sequence: data.sequence } as const;
      if (data.state === 'PROCESSED' && typeof data.result?.reason === 'string' &&
          (data.result.orderId === undefined || independentSpotSequence(data.result.orderId))) {
        return { state: 'PROCESSED', sequence: data.sequence, reason: data.result.reason, orderId: data.result.orderId } as const;
      }
    }
    throw new ApiError('BAD_RESPONSE', 'Не удалось подтвердить результат заявки.', 200);
  }

  submitSandboxLimit(order: SpotLimit, signal: AbortSignal) {
    return this.spotReceipt('/v1/exchange/spot/orders', signal, { ...order, type: 'LIMIT' });
  }

  async cancelSandboxOrder(orderId: string, clientRequestId: string, signal: AbortSignal) {
    if (!independentSpotSequence(orderId)) throw new ApiError('BAD_RESPONSE', 'Неверный номер заявки.', 0);
    return this.spotReceipt('/v1/exchange/spot/orders/' + orderId + '/cancel', signal, { clientRequestId });
  }

  async sandboxCommand(sequence: string, signal: AbortSignal) {
    if (!independentSpotSequence(sequence)) throw new ApiError('BAD_RESPONSE', 'Неверный номер запроса.', 0);
    const receipt = await this.spotReceipt('/v1/exchange/spot/commands/' + sequence, signal);
    if (receipt.sequence !== sequence) throw new ApiError('BAD_RESPONSE', 'Неверный номер ответа.', 200);
    return receipt;
  }

  async independentSpotAccountView(limit: number, signal?: AbortSignal): Promise<IndependentSpotAccountView> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new ApiError('BAD_RESPONSE', 'Неверный размер истории спота.', 0);
    const data = await this.call<unknown>('GET', `/v1/exchange/spot/account-view${query({ limit })}`, {
      signal, sessionVersion: this.sessionVersion,
    });
    const view = parseIndependentSpotAccountView(data, limit);
    if (view === null) throw new ApiError('BAD_RESPONSE', 'Неверный формат тестового счёта VeltriX.', 200);
    return view;
  }

  async independentSpotAccountingReport(symbol: string, signal?: AbortSignal): Promise<SpotAccountingReport> {
    if (!validAccountingSymbol(symbol)) throw new ApiError('BAD_RESPONSE', 'Неверная торговая пара VeltriX.', 0);
    const data = await this.call<unknown>('GET', `/v1/exchange/spot/accounting-evidence${query({ symbol })}`, {
      signal, sessionVersion: this.sessionVersion,
    });
    const report = parseSpotAccountingReport(data, symbol);
    if (report === null) throw new ApiError('BAD_RESPONSE', 'Неверный формат данных себестоимости VeltriX.', 200);
    return report;
  }

  async independentSpotPortfolioHistory(signal?: AbortSignal, capture = false): Promise<IndependentSpotPortfolioHistoryData> {
    const data = await this.call<unknown>(capture ? 'POST' : 'GET', '/v1/exchange/spot/portfolio-history', {
      signal, sessionVersion: this.sessionVersion, ...(capture ? { body: {} } : {}),
    });
    const history = parseSpotPortfolioHistory(data);
    if (history === null) throw new ApiError('BAD_RESPONSE', 'Неверная история стоимости VeltriX.', 200);
    return history;
  }

  async setIndependentSpotPortfolioAutoCapture(enabled: boolean, signal?: AbortSignal): Promise<IndependentSpotPortfolioHistoryData> {
    const data = await this.call<unknown>('PATCH', '/v1/exchange/spot/portfolio-history/auto', {
      body: { enabled }, signal, sessionVersion: this.sessionVersion,
    });
    const history = parseSpotPortfolioHistory(data);
    if (history === null || history.autoCapture !== enabled) throw new ApiError('BAD_RESPONSE', 'Неверное состояние автосохранения VeltriX.', 200);
    return history;
  }

  async independentSpotBalances(signal?: AbortSignal): Promise<IndependentSpotBalance[]> {
    const data = await this.call<unknown>('GET', '/v1/exchange/accounts', { signal, sessionVersion: this.sessionVersion });
    const balances = parseIndependentSpotBalances(data);
    if (balances === null) throw new ApiError('BAD_RESPONSE', 'Неверный формат тестовых балансов VeltriX.', 200);
    return balances;
  }

  async independentSpotOrders(limit: number, before: string | null = null, signal?: AbortSignal): Promise<IndependentSpotOrderPage> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200 || (before !== null && !independentSpotSequence(before))) {
      throw new ApiError('BAD_RESPONSE', 'Неверная страница спотовых заявок.', 0);
    }
    const data = await this.call<unknown>('GET', `/v1/exchange/spot/orders${query({ limit, before })}`, {
      signal, sessionVersion: this.sessionVersion,
    });
    const page = parseIndependentSpotOrders(data, before, limit);
    if (page === null) throw new ApiError('BAD_RESPONSE', 'Неверный формат спотовых заявок VeltriX.', 200);
    return page;
  }

  async independentSpotExecutions(limit: number, before: string | null = null, signal?: AbortSignal, filter: IndependentSpotExecutionFilter = {}): Promise<IndependentSpotExecutionPage> {
    if (!validSpotExecutionFilter(filter) || !Number.isInteger(limit) || limit < 1 || limit > 200 || (before !== null && !independentSpotSequence(before))) {
      throw new ApiError('BAD_RESPONSE', 'Неверная страница исполнений.', 0);
    }
    const data = await this.call<unknown>('GET', `/v1/exchange/spot/executions${query({ limit, before, symbol: filter.symbol, side: filter.side, role: filter.role })}`, {
      signal, sessionVersion: this.sessionVersion,
    });
    const page = parseIndependentSpotExecutions(data, before, limit, filter);
    if (page === null) throw new ApiError('BAD_RESPONSE', 'Неверный формат исполнений VeltriX.', 200);
    return page;
  }

  config(): Promise<PublicConfig> {
    return this.call<PublicConfig>('GET', '/v1/config', { auth: false });
  }

  quotes(): Promise<{ quotes: { symbol: string; quote: VeltrixQuote | null; unavailable: { reason: string; market: string } | null }[]; serverTime: number }> {
    return this.call('GET', '/v1/market/quotes', { auth: false });
  }

  /** 24h statistics of the pair at the exchange (Phase 5 M3). Public. */
  ticker(symbol: string): Promise<MarketTicker24h> {
    return this.call<MarketTicker24h>('GET', `/v1/market/ticker${query({ symbol })}`, { auth: false });
  }

  /** Latest public trades at the exchange (never DEMO orders). Public. */
  marketTrades(symbol: string): Promise<MarketTrades> {
    return this.call<MarketTrades>('GET', `/v1/market/trades${query({ symbol })}`, { auth: false });
  }

  /** Exchange candles (raw Bybit prices, no VeltriX spread). Public. */
  candles(symbol: string, interval: CandleInterval): Promise<MarketCandles> {
    return this.call<MarketCandles>('GET', `/v1/market/candles${query({ symbol, interval })}`, { auth: false });
  }

  orderBook(symbol: string, depth: number): Promise<OrderBookView> {
    return this.call<OrderBookView>('GET', `/v1/market/orderbook${query({ symbol, depth })}`, { auth: false });
  }

  // ------------------------------------------------------------ DEMO trading

  account(): Promise<DemoAccount> {
    return this.call<DemoAccount>('GET', '/v1/demo/account');
  }

  resetAccount(): Promise<DemoAccount> {
    return this.call<DemoAccount>('POST', '/v1/demo/account/reset');
  }

  placeOrder(order: PlaceOrderRequest): Promise<PlaceOrderResponse> {
    return this.call<PlaceOrderResponse>('POST', '/v1/demo/orders', { body: { type: 'MARKET', ...order } });
  }

  /** Phase 11: OCO — a limit leg and a stop leg with one reservation. */
  placeOco(order: PlaceOcoRequest): Promise<PlaceOcoResponse> {
    return this.call<PlaceOcoResponse>('POST', '/v1/demo/orders/oco', { body: order });
  }

  /** Phase 11: results computed from the server ledger. */
  performance(days = 30): Promise<TradingPerformance> {
    return this.call<TradingPerformance>('GET', `/v1/portfolio/performance${query({ days })}`);
  }

  journal(q: { limit?: number; cursor?: string | null; symbol?: string; tag?: string } = {}): Promise<Page<JournalEntry>> {
    return this.call<Page<JournalEntry>>('GET', `/v1/journal${query({ limit: q.limit, cursor: q.cursor ?? undefined, symbol: q.symbol, tag: q.tag })}`);
  }

  async updateJournal(orderId: string, patch: JournalUpdateRequest): Promise<JournalEntry> {
    return (await this.call<{ entry: JournalEntry }>('PATCH', `/v1/journal/${encodeURIComponent(orderId)}`, { body: patch })).entry;
  }

  async clearJournal(orderId: string): Promise<JournalEntry> {
    return (await this.call<{ entry: JournalEntry }>('DELETE', `/v1/journal/${encodeURIComponent(orderId)}`)).entry;
  }

  // ---------------------------------------------------------------- futures simulator (DEMO)

  futuresLimits(): Promise<FuturesLimits> {
    return this.call<FuturesLimits>('GET', '/v1/futures/limits');
  }

  futuresPreview(q: { symbol: string; side: FuturesSide; leverage: number; margin: string; stopLoss?: string; takeProfit?: string }): Promise<FuturesPreview> {
    return this.call<FuturesPreview>('GET', `/v1/futures/preview${query({ symbol: q.symbol, side: q.side, leverage: q.leverage, margin: q.margin, stopLoss: q.stopLoss, takeProfit: q.takeProfit })}`);
  }

  async futuresPositions(): Promise<FuturesPosition[]> {
    return (await this.call<{ items: FuturesPosition[] }>('GET', '/v1/futures/positions')).items;
  }

  futuresHistory(q: { limit?: number; cursor?: string | null } = {}): Promise<Page<FuturesPosition>> {
    return this.call<Page<FuturesPosition>>('GET', `/v1/futures/history${query({ limit: q.limit, cursor: q.cursor ?? undefined })}`);
  }

  futuresOpen(request: FuturesOpenRequest): Promise<FuturesOpenResponse> {
    return this.call<FuturesOpenResponse>('POST', '/v1/futures/positions', { body: request });
  }

  futuresProtect(positionId: string, request: FuturesProtectRequest): Promise<FuturesProtectResponse> {
    return this.call<FuturesProtectResponse>('POST', `/v1/futures/positions/${encodeURIComponent(positionId)}/protection`, { body: request });
  }

  futuresClose(positionId: string, request: FuturesCloseRequest): Promise<FuturesCloseResponse> {
    return this.call<FuturesCloseResponse>('POST', `/v1/futures/positions/${encodeURIComponent(positionId)}/close`, { body: request });
  }

  journalStats(): Promise<JournalStats> {
    return this.call<JournalStats>('GET', '/v1/journal/stats');
  }

  /** CSV text of the whole journal. */
  exportJournal(): Promise<string> {
    return this.call<string>('GET', '/v1/journal/export', { raw: true });
  }

  /** Phase 11: volatility, ranges and anomalies of the VeltriX pairs. */
  marketIntelligence(): Promise<MarketIntelligence> {
    return this.call<MarketIntelligence>('GET', '/v1/market/intelligence', { auth: false });
  }

  /** Phase 12: the execution feed and the reference venues of one pair. */
  marketLiquidity(symbol: string): Promise<LiquidityOverview> {
    return this.call<LiquidityOverview>('GET', `/v1/market/liquidity?symbol=${encodeURIComponent(symbol)}`, { auth: false });
  }

  /** Open DEMO limit orders, oldest first (Phase 5). */
  openOrders(symbol?: string): Promise<Page<DemoOrder>> {
    return this.call<Page<DemoOrder>>('GET', `/v1/demo/orders${query({ open: 'true', symbol })}`);
  }

  /** Cancels an open limit order; the reservation comes back. Cancelling twice is safe. */
  cancelOrder(orderId: string): Promise<{ order: DemoOrder; balances: DemoBalance[] }> {
    return this.call('POST', `/v1/demo/orders/${encodeURIComponent(orderId)}/cancel`);
  }

  orders(q: ListQuery = {}): Promise<Page<DemoOrder>> {
    return this.call<Page<DemoOrder>>('GET', `/v1/demo/orders${query({ limit: q.limit, before: q.before, symbol: q.symbol })}`);
  }

  async order(orderId: string): Promise<DemoOrder> {
    return (await this.call<{ order: DemoOrder }>('GET', `/v1/demo/orders/${encodeURIComponent(orderId)}`)).order;
  }

  trades(q: ListQuery = {}): Promise<Page<DemoTrade>> {
    return this.call<Page<DemoTrade>>('GET', `/v1/demo/trades${query({ limit: q.limit, before: q.before, symbol: q.symbol })}`);
  }

  ledger(q: ListQuery = {}): Promise<Page<DemoLedgerEntry>> {
    return this.call<Page<DemoLedgerEntry>>('GET', `/v1/demo/ledger${query({ limit: q.limit, before: q.before })}`);
  }

  /** Phase 4: value of the DEMO account by day; days without a complete snapshot are gaps. */
  portfolioHistory(days: 7 | 30 | 90): Promise<PortfolioHistory> {
    return this.call<PortfolioHistory>('GET', `/v1/portfolio/history${query({ days })}`);
  }

  portfolio(): Promise<DemoPortfolio> {
    return this.call<DemoPortfolio>('GET', '/v1/portfolio');
  }

  // ------------------------------------------------------------ notifications and alerts

  notifications(q: { limit?: number; before?: string | null; unreadOnly?: boolean } = {}): Promise<NotificationList> {
    return this.call<NotificationList>('GET', `/v1/notifications${query({ limit: q.limit, before: q.before, unreadOnly: q.unreadOnly === true ? 'true' : undefined })}`);
  }

  markRead(ids: readonly string[] | 'all'): Promise<{ marked: number; unreadCount: number }> {
    return this.call('POST', '/v1/notifications/read', { body: ids === 'all' ? { all: true } : { ids } });
  }

  // ------------------------------------------------------------ favourites (watchlist)

  watchlist(): Promise<WatchlistView> {
    return this.call<WatchlistView>('GET', '/v1/watchlist');
  }

  addToWatchlist(coinId: string): Promise<WatchlistView> {
    return this.call<WatchlistView>('POST', '/v1/watchlist', { body: { coinId } });
  }

  removeFromWatchlist(coinId: string): Promise<WatchlistView> {
    return this.call<WatchlistView>('DELETE', `/v1/watchlist/${encodeURIComponent(coinId)}`);
  }

  importWatchlist(coinIds: readonly string[]): Promise<WatchlistImportResult> {
    return this.call<WatchlistImportResult>('POST', '/v1/watchlist/import', { body: { coinIds } });
  }

  alerts(): Promise<{ alerts: PriceAlertView[]; maxAlerts: number; checkIntervalMs: number }> {
    return this.call('GET', '/v1/alerts');
  }

  async createAlert(alert: CreateAlertRequest): Promise<PriceAlertView> {
    return (await this.call<{ alert: PriceAlertView }>('POST', '/v1/alerts', { body: alert })).alert;
  }

  async updateAlert(id: string, patch: UpdateAlertRequest): Promise<PriceAlertView> {
    return (await this.call<{ alert: PriceAlertView }>('PATCH', `/v1/alerts/${encodeURIComponent(id)}`, { body: patch })).alert;
  }

  async deleteAlert(id: string): Promise<void> {
    await this.call('DELETE', `/v1/alerts/${encodeURIComponent(id)}`);
  }

  importAlerts(alerts: readonly CreateAlertRequest[]): Promise<{ imported: number; skipped: number }> {
    return this.call('POST', '/v1/alerts/import', { body: { alerts } });
  }

  // ------------------------------------------------------------ AI and support

  // ------------------------------------------------------------ e-mail verification

  emailStatus(): Promise<EmailVerificationView> {
    return this.call<EmailVerificationView>('GET', '/v1/auth/email');
  }

  verifyEmail(code: string): Promise<EmailVerificationView> {
    return this.call<EmailVerificationView>('POST', '/v1/auth/email/verify', { body: { code } });
  }

  resendEmailCode(): Promise<EmailVerificationView> {
    return this.call<EmailVerificationView>('POST', '/v1/auth/email/resend', { body: {} });
  }

  aiStatus(): Promise<AiStatus> {
    return this.call<AiStatus>('GET', '/v1/ai/status');
  }

  async conversations(product: AiProduct): Promise<AiConversation[]> {
    return (await this.call<{ conversations: AiConversation[] }>('GET', `/v1/ai/conversations${query({ product })}`)).conversations;
  }

  async createConversation(product: AiProduct): Promise<AiConversation> {
    return (await this.call<{ conversation: AiConversation }>('POST', '/v1/ai/conversations', { body: { product } })).conversation;
  }

  async conversation(id: string): Promise<AiConversationDetail> {
    return (await this.call<{ conversation: AiConversationDetail }>('GET', `/v1/ai/conversations/${encodeURIComponent(id)}`)).conversation;
  }

  async deleteConversation(id: string): Promise<void> {
    await this.call('DELETE', `/v1/ai/conversations/${encodeURIComponent(id)}`);
  }

  /** Phase 4: 👍/👎 on an AI answer; `none` clears it. */
  rateAiMessage(messageId: string, rating: AiFeedback | 'none'): Promise<{ messageId: string; feedback: AiFeedback | null }> {
    return this.call('POST', `/v1/ai/messages/${encodeURIComponent(messageId)}/feedback`, { body: { rating } });
  }

  async deleteAllConversations(product: AiProduct): Promise<number> {
    return (await this.call<{ deleted: number }>('DELETE', `/v1/ai/conversations${query({ product })}`)).deleted;
  }

  /**
   * The server waits for the AI up to AI_TIMEOUT_MS (at most 120 s) and then answers from the help
   * center. Retrying with the same `clientMessageId` never asks the AI twice (`replayed: true`).
   */
  sendMessage(conversationId: string, text: string, clientMessageId?: string, language: AiLanguage = 'auto', focus: { symbol?: string | null; interval?: string | null } = {}): Promise<AiReply> {
    return this.call<AiReply>('POST', `/v1/ai/conversations/${encodeURIComponent(conversationId)}/messages`, {
      body: {
        text,
        ...(clientMessageId === undefined ? {} : { clientMessageId }),
        ...(language === 'auto' ? {} : { language }),
        // Phase 9: what the user looks at (names only; the server reads the numbers itself).
        ...(focus.symbol ? { symbol: focus.symbol } : {}),
        ...(focus.symbol && focus.interval ? { interval: focus.interval } : {}),
      },
      timeoutMs: 130_000,
    });
  }

  supportStatus(): Promise<SupportStatus> {
    return this.call<SupportStatus>('GET', '/v1/support/status');
  }

  async articles(q: string): Promise<HelpArticleSummary[]> {
    return (await this.call<{ articles: HelpArticleSummary[] }>('GET', `/v1/support/articles${query({ q })}`, { auth: false })).articles;
  }

  async article(id: string): Promise<HelpArticle> {
    return (await this.call<{ article: HelpArticle }>('GET', `/v1/support/articles/${encodeURIComponent(id)}`, { auth: false })).article;
  }

  async tickets(): Promise<SupportTicket[]> {
    return (await this.call<{ tickets: SupportTicket[] }>('GET', '/v1/support/tickets')).tickets;
  }

  /** Category the server suggests for a support text (keywords, no AI call). */
  classifySupport(text: string): Promise<SupportClassification> {
    return this.call<SupportClassification>('POST', '/v1/support/classify', { body: { text } });
  }

  async createTicket(ticket: { category: TicketCategory; subject: string; message: string }): Promise<SupportTicket> {
    return (await this.call<{ ticket: SupportTicket }>('POST', '/v1/support/tickets', { body: ticket })).ticket;
  }

  // ------------------------------------------------------------ passkeys (WebAuthn; the website only, see docs/security/PASSKEYS.md)

  async passkeysEnabled(): Promise<boolean> {
    return (await this.call<{ enabled: boolean }>('GET', '/v1/auth/passkey', { auth: false })).enabled;
  }

  passkeyLoginOptions(): Promise<PasskeyRequestOptionsJson> {
    return this.call<PasskeyRequestOptionsJson>('POST', '/v1/auth/passkey/options', { auth: false, body: {} });
  }

  /** Sign-in without a password (the server requires user verification). */
  async loginPasskey(assertion: PasskeyAssertionJson): Promise<AuthResult> {
    const result = await this.call<AuthResult>('POST', '/v1/auth/passkey', { auth: false, body: assertion });
    await this.storeToken(result.session.token);
    return result;
  }

  passkeyMfaOptions(challenge: string): Promise<PasskeyRequestOptionsJson> {
    return this.call<PasskeyRequestOptionsJson>('POST', '/v1/auth/passkey/mfa/options', { auth: false, body: { challenge } });
  }

  /** The second step after MFA_REQUIRED, with a passkey instead of the code. */
  async loginMfaPasskey(challenge: string, assertion: PasskeyAssertionJson): Promise<AuthResult> {
    const result = await this.call<AuthResult>('POST', '/v1/auth/passkey/mfa', { auth: false, body: { challenge, ...assertion } });
    await this.storeToken(result.session.token);
    return result;
  }

  passkeys(): Promise<PasskeyListView> {
    return this.call<PasskeyListView>('GET', '/v1/me/passkeys');
  }

  passkeyCreationOptions(password: string): Promise<PasskeyCreationOptionsJson> {
    return this.call<PasskeyCreationOptionsJson>('POST', '/v1/me/passkeys/options', { body: { password } });
  }

  async addPasskey(registration: PasskeyRegistrationJson, name?: string): Promise<PasskeyView> {
    return (await this.call<{ passkey: PasskeyView }>('POST', '/v1/me/passkeys', { body: { ...registration, ...(name ? { name } : {}) } })).passkey;
  }

  async renamePasskey(id: string, name: string): Promise<PasskeyView> {
    return (await this.call<{ passkey: PasskeyView }>('PATCH', `/v1/me/passkeys/${encodeURIComponent(id)}`, { body: { name } })).passkey;
  }

  async deletePasskey(id: string, password: string): Promise<readonly PasskeyView[]> {
    return (await this.call<{ passkeys: PasskeyView[] }>('DELETE', `/v1/me/passkeys/${encodeURIComponent(id)}`, { body: { password } })).passkeys;
  }

  // ------------------------------------------------------------ transport

  private async currentToken(): Promise<string | null> {
    if (this.token === undefined) this.token = await this.options.tokens.load();
    return this.token;
  }

  private async storeToken(token: string | null): Promise<void> {
    this.sessionVersion += 1;
    this.token = token;
    if (token === null) await this.options.tokens.clear();
    else await this.options.tokens.save(token);
  }

  /** Generic signed-in call for feature modules that keep their own typed wrappers (community). */
  request<T>(method: Method, path: string, body?: unknown): Promise<T> {
    return this.call<T>(method, path, body === undefined ? {} : { body });
  }

  private async call<T>(method: Method, path: string, options: CallOptions = {}): Promise<T> {
    const base = this.options.baseUrl;
    if (base === null) throw new ApiError('NOT_CONFIGURED', MESSAGES.NOT_CONFIGURED ?? 'Not configured', 0);
    const auth = options.auth ?? true;
    const assertCurrentSession = () => {
      if (options.sessionVersion !== undefined &&
          (options.sessionVersion !== this.sessionVersion || options.signal?.aborted)) {
        throw new ApiError('NETWORK', 'Request cancelled', 0);
      }
    };
    assertCurrentSession();
    const headers: Record<string, string> = { accept: 'application/json' };
    if (this.options.clientName) headers['x-veltrix-client'] = this.options.clientName;
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    let token: string | null = null;
    if (auth) {
      token = await this.currentToken();
      assertCurrentSession();
      if (token === null) throw new ApiError('UNAUTHORIZED', MESSAGES.UNAUTHORIZED ?? 'Unauthorized', 401);
      // Website: the server sent "cookie" instead of the token; the browser sends the HttpOnly cookie itself.
      if (token !== WEB_COOKIE_SESSION) headers.authorization = `Bearer ${token}`;
    }
    // The Web cookie marker is identical across logins, so a response must also match its generation.
    const requestSessionVersion = this.sessionVersion;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? this.options.timeoutMs ?? 15_000);
    const onAbort = () => controller.abort();
    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener('abort', onAbort);
    let response: Response;
    try {
      response = await this.fetchImpl(`${base}${path}`, {
        method,
        headers,
        signal: controller.signal,
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      });
    } catch {
      if (options.signal?.aborted) throw new ApiError('NETWORK', 'Request cancelled', 0);
      throw controller.signal.aborted ? new ApiError('TIMEOUT', MESSAGES.TIMEOUT ?? 'Timeout', 0) : new ApiError('NETWORK', MESSAGES.NETWORK ?? 'Network error', 0);
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    }
    let body: unknown;
    try {
      const text = await response.text();
      if (options.raw === true && response.ok) return text as T;
      body = text === '' ? null : JSON.parse(text);
    } catch {
      throw new ApiError('BAD_RESPONSE', MESSAGES.BAD_RESPONSE ?? 'Bad response', response.status);
    }
    assertCurrentSession();
    if (!response.ok) {
      if (isErrorBody(body)) {
        const error = new ApiError(body.error.code, body.error.message, response.status, body.error.details);
        if (auth && response.status === 401 && error.code === 'UNAUTHORIZED' && token !== null &&
            token === this.token && requestSessionVersion === this.sessionVersion) {
          await this.storeToken(null);
          if (this.sessionVersion === requestSessionVersion + 1) this.options.onSessionExpired?.();
        }
        throw error;
      }
      throw new ApiError('BAD_RESPONSE', `HTTP ${response.status}`, response.status);
    }
    if (typeof body !== 'object' || body === null || (body as { ok?: unknown }).ok !== true) throw new ApiError('BAD_RESPONSE', MESSAGES.BAD_RESPONSE ?? 'Bad response', response.status);
    return (body as { data: T }).data;
  }
}
