/**
 * The ExecutionVenue port: everything LIVE mode needs from an exchange, independent of Bybit.
 * SANDBOX (DEMO) mode never uses this port — it keeps the in-house demo engine (src/demo-trading).
 * LIVE mode talks to an exchange ONLY through this port, and only after every activation gate holds
 * (src/live-trading/gates.ts).
 */
import type {
  AmendOrderRequest,
  InstrumentRules,
  LiveCategory,
  OrderRef,
  PlaceOrderRequest,
  PrivateEvent,
  VenueAck,
  VenueBalance,
  VenueCredentials,
  VenueExecution,
  VenueHealth,
  VenueOrder,
  VenuePosition,
  KeyInfo,
} from './types.ts';

export interface ExecutionsQuery {
  readonly category: LiveCategory;
  readonly orderLinkId?: string;
  readonly startTime?: number;
  readonly endTime?: number;
}

export interface PrivateStream {
  start(): void;
  stop(): void;
  /** True between a completed REST resync and the next disconnect. */
  readonly trusted: boolean;
  markTrusted(): void;
}

export interface ExecutionVenue {
  readonly id: 'bybit';
  getBalances(creds: VenueCredentials): Promise<VenueBalance[]>;
  getOpenOrders(creds: VenueCredentials, category: LiveCategory): Promise<VenueOrder[]>;
  getOrderHistory(creds: VenueCredentials, category: LiveCategory, query?: { readonly startTime?: number; readonly endTime?: number }): Promise<VenueOrder[]>;
  getExecutions(creds: VenueCredentials, query: ExecutionsQuery): Promise<VenueExecution[]>;
  getPositions(creds: VenueCredentials, category: LiveCategory): Promise<VenuePosition[]>;
  /** NEVER retried. A timeout / unknown outcome throws a non-definitive VenueError: resolve with getOrderStatus. */
  placeOrder(creds: VenueCredentials, request: PlaceOrderRequest): Promise<VenueAck>;
  amendOrder(creds: VenueCredentials, request: AmendOrderRequest): Promise<VenueAck>;
  cancelOrder(creds: VenueCredentials, ref: OrderRef): Promise<VenueAck>;
  /** The order by its client order id (open orders first, then history); null when the venue has no record. */
  getOrderStatus(creds: VenueCredentials, ref: OrderRef): Promise<VenueOrder | null>;
  getInstrument(category: LiveCategory, symbol: string): Promise<InstrumentRules>;
  getKeyInfo(creds: VenueCredentials): Promise<KeyInfo>;
  /** Private event stream for one account. Events are validated before they reach `onEvent`. */
  openPrivateStream(creds: VenueCredentials, onEvent: (event: PrivateEvent) => void): PrivateStream;
  /** ms a write must wait because of rate limits of this key/endpoint or an IP ban window (0 = may send). Sends nothing. */
  sendWait(creds: VenueCredentials, op: 'create' | 'amend' | 'cancel'): number;
  health(): VenueHealth;
}
