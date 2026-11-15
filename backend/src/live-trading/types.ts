/**
 * LIVE trading — types. Deliberately separate from the DEMO contracts (src/contracts/api-types.ts):
 * nothing here can be passed where a DEMO object is expected and vice versa. Every money object carries
 * `mode: 'LIVE'` and every number that comes from the venue is labelled "venue-reported" with the time
 * it was reported/fetched. VeltriX never holds client funds: balances and positions are read from the
 * venue, never computed or invented here.
 */

export type LiveMode = 'LIVE';
export type VenueId = 'bybit';
export type VenueEnv = 'mainnet' | 'testnet';
/** Spot by default; derivatives only behind a second flag (env + admin flag). */
export type LiveCategory = 'spot' | 'linear';
export type LiveSide = 'BUY' | 'SELL';
export type LiveOrderType = 'MARKET' | 'LIMIT';
export type LiveTimeInForce = 'GTC' | 'IOC' | 'FOK' | 'POST_ONLY';

/**
 * Persisted order state machine:
 *   CREATED → SENT → ACKED | REJECTED | UNKNOWN
 *   ACKED → PARTIALLY_FILLED → FILLED | CANCELLED;  ACKED → REJECTED (asynchronous venue reject)
 *   UNKNOWN → (resolved by querying orderLinkId) ACKED | PARTIALLY_FILLED | FILLED | CANCELLED | REJECTED
 */
export const LIVE_ORDER_STATES = ['CREATED', 'SENT', 'ACKED', 'REJECTED', 'UNKNOWN', 'PARTIALLY_FILLED', 'FILLED', 'CANCELLED'] as const;
export type LiveOrderState = (typeof LIVE_ORDER_STATES)[number];
export const TERMINAL_STATES: ReadonlySet<LiveOrderState> = new Set(['REJECTED', 'FILLED', 'CANCELLED']);

/** Allowed transitions; same-state "transitions" (more fills, amend acks) are recorded as events too. */
export const TRANSITIONS: Readonly<Record<LiveOrderState, readonly LiveOrderState[]>> = {
  CREATED: ['SENT', 'REJECTED'],
  SENT: ['ACKED', 'REJECTED', 'UNKNOWN', 'PARTIALLY_FILLED', 'FILLED', 'CANCELLED'],
  UNKNOWN: ['ACKED', 'PARTIALLY_FILLED', 'FILLED', 'CANCELLED', 'REJECTED'],
  // An asynchronous reject after the ack (the venue's ack only means "received"); REJECTED releases the reservation.
  ACKED: ['ACKED', 'PARTIALLY_FILLED', 'FILLED', 'CANCELLED', 'REJECTED'],
  PARTIALLY_FILLED: ['PARTIALLY_FILLED', 'FILLED', 'CANCELLED'],
  REJECTED: [],
  FILLED: [],
  CANCELLED: [],
};

export function canTransition(from: LiveOrderState, to: LiveOrderState): boolean {
  return TRANSITIONS[from].includes(to);
}

/** What the venue says about an order (strictly validated, decimals kept as strings). */
export interface VenueOrder {
  readonly venueOrderId: string;
  readonly orderLinkId: string;
  readonly category: LiveCategory;
  readonly symbol: string;
  readonly side: LiveSide;
  readonly orderType: LiveOrderType;
  readonly price: string;
  readonly qty: string;
  /** Venue status as reported (New, PartiallyFilled, Filled, …). */
  readonly venueStatus: string;
  /** Local state the venue status maps to. */
  readonly state: LiveOrderState;
  readonly avgPrice: string | null;
  readonly cumExecQty: string;
  readonly cumExecValue: string;
  readonly leavesQty: string;
  readonly rejectReason: string | null;
  readonly createdTime: number;
  readonly updatedTime: number;
}

export interface VenueExecution {
  readonly execId: string;
  readonly venueOrderId: string;
  readonly orderLinkId: string;
  readonly category: LiveCategory;
  readonly symbol: string;
  readonly side: LiveSide;
  readonly execPrice: string;
  readonly execQty: string;
  readonly execValue: string;
  readonly execFee: string;
  readonly feeCurrency: string | null;
  readonly execType: string;
  readonly execTime: number;
  readonly isMaker: boolean;
}

export interface VenueBalance {
  readonly coin: string;
  readonly walletBalance: string;
  readonly locked: string;
  readonly equity: string;
  readonly usdValue: string | null;
}

export interface VenuePosition {
  readonly category: LiveCategory;
  readonly symbol: string;
  readonly side: 'BUY' | 'SELL' | 'NONE';
  readonly size: string;
  readonly avgPrice: string;
  readonly markPrice: string;
  readonly unrealisedPnl: string;
  readonly positionIdx: number;
  readonly updatedTime: number;
}

export interface InstrumentRules {
  readonly category: LiveCategory;
  readonly symbol: string;
  readonly baseCoin: string;
  readonly quoteCoin: string;
  readonly tickSize: string;
  readonly qtyStep: string;
  readonly minQty: string;
  readonly maxQty: string | null;
  readonly minNotional: string | null;
  readonly maxNotional: string | null;
}

export interface PlaceOrderRequest {
  readonly category: LiveCategory;
  readonly symbol: string;
  readonly side: LiveSide;
  readonly orderType: LiveOrderType;
  readonly qty: string;
  readonly price: string | null;
  readonly timeInForce: LiveTimeInForce;
  /** Generated server-side, unique, persisted BEFORE the request is sent. */
  readonly orderLinkId: string;
}

export interface AmendOrderRequest {
  readonly category: LiveCategory;
  readonly symbol: string;
  readonly orderLinkId: string;
  readonly qty: string | null;
  readonly price: string | null;
}

export interface OrderRef {
  readonly category: LiveCategory;
  readonly symbol: string;
  readonly orderLinkId: string;
}

export interface VenueAck {
  readonly venueOrderId: string;
  readonly orderLinkId: string;
}

/** Events of the private stream, already validated. */
export type PrivateEvent =
  | { readonly kind: 'order'; readonly orders: readonly VenueOrder[] }
  | { readonly kind: 'execution'; readonly executions: readonly VenueExecution[] }
  | { readonly kind: 'wallet'; readonly balances: readonly VenueBalance[]; readonly at: number }
  | { readonly kind: 'position'; readonly positions: readonly VenuePosition[]; readonly at: number }
  /** The stream is (re)connected and authenticated; it must not be trusted until a REST resync finished. */
  | { readonly kind: 'connected' }
  | { readonly kind: 'disconnected'; readonly reason: string; readonly retryInMs: number };

export interface VenueHealth {
  readonly venue: VenueId;
  readonly env: VenueEnv;
  readonly reachable: boolean | null;
  readonly clockOffsetMs: number | null;
  readonly rateLimit: { readonly remaining: number | null; readonly limit: number | null; readonly resetAt: number | null };
  readonly lastError: string | null;
  readonly checkedAt: number | null;
}

/** Credentials as held in memory for one request; never logged, never returned, never stored in plaintext. */
export interface VenueCredentials {
  readonly apiKey: string;
  readonly apiSecret: string;
}

export interface KeyInfo {
  readonly apiKey: string;
  readonly readOnly: boolean;
  readonly permissions: Readonly<Record<string, readonly string[]>>;
  readonly ips: readonly string[];
  readonly uta: boolean;
  readonly type: number | null;
}
