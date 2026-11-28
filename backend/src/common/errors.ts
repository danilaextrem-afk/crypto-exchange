/** Stable, documented error codes. Clients may switch on `code`; `message` is for humans/logs. */
export const ErrorCodes = {
  INVALID_REQUEST: 'INVALID_REQUEST',
  INVALID_QUANTITY: 'INVALID_QUANTITY',
  /** Limit price not positive, off the tick grid, or too far from the market. */
  INVALID_PRICE: 'INVALID_PRICE',
  /** Cancel of an order that is already filled, cancelled or rejected. */
  ORDER_NOT_OPEN: 'ORDER_NOT_OPEN',
  UNAUTHORIZED: 'UNAUTHORIZED',
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  /** Final release: the password was right, the second factor is needed (details: challenge, expiresAt). */
  MFA_REQUIRED: 'MFA_REQUIRED',
  /** Final release: the one-time code was wrong, used or expired. */
  MFA_INVALID: 'MFA_INVALID',
  /** Final release: staff must switch on two-factor sign-in before using the admin panel. */
  MFA_SETUP_REQUIRED: 'MFA_SETUP_REQUIRED',
  /** Final release: signed in, but this role may not do that. */
  FORBIDDEN: 'FORBIDDEN',
  /** Final release: the account was suspended by the platform (reversible). */
  ACCOUNT_SUSPENDED: 'ACCOUNT_SUSPENDED',
  /** Final release: maintenance mode — new orders, resets and registrations wait. */
  MAINTENANCE: 'MAINTENANCE',
  EMAIL_TAKEN: 'EMAIL_TAKEN',
  WEAK_PASSWORD: 'WEAK_PASSWORD',
  UNKNOWN_SYMBOL: 'UNKNOWN_SYMBOL',
  LIMIT_REACHED: 'LIMIT_REACHED',
  /** Futures: the stop loss is on the wrong side of the price, beyond the liquidation price, or off the tick grid. */
  INVALID_STOP_LOSS: 'INVALID_STOP_LOSS',
  /** Futures: the take profit is on the wrong side of the price or off the tick grid. */
  INVALID_TAKE_PROFIT: 'INVALID_TAKE_PROFIT',
  /** Futures risk limit: the leverage is above the maximum allowed for the pair. */
  LEVERAGE_LIMIT_EXCEEDED: 'LEVERAGE_LIMIT_EXCEEDED',
  /** Futures risk limit: the total margin would exceed the allowed share of the DEMO equity. */
  MARGIN_SHARE_LIMIT_EXCEEDED: 'MARGIN_SHARE_LIMIT_EXCEEDED',
  UPSTREAM_UNAVAILABLE: 'UPSTREAM_UNAVAILABLE',
  TICKET_ALREADY_ANSWERED: 'TICKET_ALREADY_ANSWERED',
  AI_UNAVAILABLE: 'AI_UNAVAILABLE',
  AI_LIMIT_REACHED: 'AI_LIMIT_REACHED',
  FEATURE_DISABLED: 'FEATURE_DISABLED',
  INSUFFICIENT_FUNDS: 'INSUFFICIENT_FUNDS',
  NOT_FOUND: 'NOT_FOUND',
  METHOD_NOT_ALLOWED: 'METHOD_NOT_ALLOWED',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  UNSUPPORTED_MEDIA_TYPE: 'UNSUPPORTED_MEDIA_TYPE',
  RATE_LIMITED: 'RATE_LIMITED',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  /** LIVE: an order of this venue account on this symbol has an unknown outcome; a new one is not sent until it is resolved. */
  ORDER_OUTCOME_PENDING: 'ORDER_OUTCOME_PENDING',
  MARKET_DATA_UNAVAILABLE: 'MARKET_DATA_UNAVAILABLE',
  /** Phase 12: the execution price differs from the reference venues by more than the limit (LIQUIDITY_GUARD=block). */
  PRICE_CHECK_FAILED: 'PRICE_CHECK_FAILED',
  QUOTE_UNAVAILABLE: 'QUOTE_UNAVAILABLE',
  EMAIL_NOT_VERIFIED: 'EMAIL_NOT_VERIFIED',
  VERIFICATION_CODE_INVALID: 'VERIFICATION_CODE_INVALID',
  VERIFICATION_CODE_EXPIRED: 'VERIFICATION_CODE_EXPIRED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  /** LIVE: at least one activation gate is closed (details.reasons); nothing was sent to the venue. */
  LIVE_TRADING_CLOSED: 'LIVE_TRADING_CLOSED',
  /** LIVE: the feature exists as an interface only (e.g. broker OAuth without an approved application). */
  LIVE_NOT_AVAILABLE: 'LIVE_NOT_AVAILABLE',
  /** LIVE: a local risk limit refused the order before it was sent (details.limit). */
  RISK_LIMIT: 'RISK_LIMIT',
  /** LIVE: the venue refused the request (details.venueKind, details.retCode). */
  VENUE_REJECTED: 'VENUE_REJECTED',
  /** LIVE: the venue did not answer usably (timeout, 5xx, malformed answer). */
  VENUE_UNAVAILABLE: 'VENUE_UNAVAILABLE',
  /** LIVE: the venue refuses access from this server's region (HTTP 403). Never worked around. */
  VENUE_UNAVAILABLE_REGION: 'VENUE_UNAVAILABLE_REGION',
  /** LIVE: the link still has open orders (details.orders); cancel them first (POST /v1/live/links/{id}/cancel-all). */
  LIVE_OPEN_ORDERS: 'LIVE_OPEN_ORDERS',
  /** LIVE: the API key can not be linked (details.problems: withdrawal/transfer permission, no IP restriction, …). */
  VENUE_KEY_REJECTED: 'VENUE_KEY_REJECTED',
} as const;

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly httpStatus: number;
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(code: ErrorCode, message: string, httpStatus: number, details?: Record<string, unknown>) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

export function isAppError(value: unknown): value is AppError {
  return value instanceof AppError;
}

/** Thrown by loadConfig when the environment is invalid. Lists every problem at once. */
export class ConfigError extends Error {
  readonly problems: readonly string[];
  constructor(problems: readonly string[]) {
    super(`Invalid configuration:\n - ${problems.join('\n - ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}
