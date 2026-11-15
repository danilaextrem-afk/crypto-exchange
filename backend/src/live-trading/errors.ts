/**
 * Typed venue errors. Every failure of a venue call becomes exactly one VenueError with:
 *  - `kind`: what happened (mapped from the HTTP status and Bybit's retCode — docs/live/BYBIT-INTEGRATION-REPORT.md §2.3);
 *  - `definitive`: true when the venue certainly did NOT act on the request (it answered with a refusal).
 *    false means the outcome is unknown (timeout, network error, 5xx, unreadable answer): a WRITE in that
 *    situation must be resolved by querying, never by sending it again.
 */
export type VenueErrorKind =
  | 'AUTH'
  | 'PERMISSION'
  | 'IP_NOT_ALLOWED'
  | 'RATE_LIMITED'
  | 'CLOCK_SKEW'
  | 'COMPLIANCE'
  | 'UNAVAILABLE_REGION'
  | 'INSUFFICIENT_BALANCE'
  | 'INVALID_ORDER'
  | 'ORDER_NOT_FOUND'
  | 'ORDER_NOT_OPEN'
  | 'DUPLICATE_ORDER_LINK_ID'
  | 'SERVER_ERROR'
  | 'TIMEOUT'
  | 'NETWORK'
  | 'MALFORMED_RESPONSE'
  | 'REJECTED';

export class VenueError extends Error {
  readonly kind: VenueErrorKind;
  readonly definitive: boolean;
  readonly retCode: number | null;
  readonly httpStatus: number | null;
  /** For RATE_LIMITED: when the venue says the limit resets (ms epoch), if known. */
  readonly retryAt: number | null;

  constructor(kind: VenueErrorKind, message: string, options: { definitive: boolean; retCode?: number | null; httpStatus?: number | null; retryAt?: number | null }) {
    super(message);
    this.name = 'VenueError';
    this.kind = kind;
    this.definitive = options.definitive;
    this.retCode = options.retCode ?? null;
    this.httpStatus = options.httpStatus ?? null;
    this.retryAt = options.retryAt ?? null;
  }
}

export function isVenueError(value: unknown): value is VenueError {
  return value instanceof VenueError;
}

const RET_CODES: ReadonlyArray<[readonly number[], VenueErrorKind]> = [
  [[10003, 10004, 10007, 33004], 'AUTH'],
  [[10005], 'PERMISSION'],
  [[10010], 'IP_NOT_ALLOWED'],
  [[10006, 10018], 'RATE_LIMITED'],
  [[10002], 'CLOCK_SKEW'],
  [[10024, 10027], 'COMPLIANCE'],
  [[110004, 110007, 110012, 170131], 'INSUFFICIENT_BALANCE'],
  [[10001, 110003, 110009, 110017, 170121, 170130, 170133, 170134, 170136, 170137, 170140, 170193, 170194], 'INVALID_ORDER'],
  [[110001, 170213], 'ORDER_NOT_FOUND'],
  [[110008, 170142], 'ORDER_NOT_OPEN'],
  [[110072, 170141], 'DUPLICATE_ORDER_LINK_ID'],
  [[10016], 'SERVER_ERROR'],
];

/** Maps a non-zero retCode. Unknown codes are a definitive refusal of that request (the venue answered "no"). */
export function fromRetCode(retCode: number, retMsg: string, retryAt: number | null = null): VenueError {
  const kind = RET_CODES.find(([codes]) => codes.includes(retCode))?.[1] ?? 'REJECTED';
  // A server error inside a 200 envelope does not say whether the request was processed.
  const definitive = kind !== 'SERVER_ERROR' && kind !== 'DUPLICATE_ORDER_LINK_ID';
  return new VenueError(kind, `Venue refused the request (retCode ${retCode}): ${retMsg.slice(0, 200)}`, { definitive, retCode, retryAt });
}

/** Maps an HTTP status that is not 200. 403 is a regional refusal or an IP ban — never worked around. */
export function fromHttpStatus(status: number, body: string): VenueError {
  if (status === 403) {
    if (/too frequent|rate limit/i.test(body)) return new VenueError('RATE_LIMITED', 'Venue refused: IP rate limit (403). Wait at least 10 minutes.', { definitive: true, httpStatus: status });
    return new VenueError('UNAVAILABLE_REGION', 'Venue refused access from this server (HTTP 403). VeltriX does not route around regional restrictions.', { definitive: true, httpStatus: status });
  }
  if (status === 401) return new VenueError('AUTH', 'Venue rejected the credentials (HTTP 401)', { definitive: true, httpStatus: status });
  if (status === 429) return new VenueError('RATE_LIMITED', 'Venue system-level frequency protection (HTTP 429)', { definitive: true, httpStatus: status });
  if (status === 400 || status === 404) return new VenueError('REJECTED', `Venue refused the request (HTTP ${status})`, { definitive: true, httpStatus: status });
  return new VenueError('SERVER_ERROR', `Venue answered HTTP ${status}`, { definitive: false, httpStatus: status });
}

/** True for errors where repeating an idempotent READ may help. */
export function isRetryableRead(error: VenueError): boolean {
  return error.kind === 'TIMEOUT' || error.kind === 'NETWORK' || error.kind === 'SERVER_ERROR' || (error.kind === 'RATE_LIMITED' && error.httpStatus !== 403) || error.kind === 'CLOCK_SKEW';
}
