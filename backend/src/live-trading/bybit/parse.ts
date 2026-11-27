/**
 * Strict validation of Bybit V5 answers. Nothing from the venue is trusted by shape: every field the
 * adapter uses is checked for type and format, unknown enum values are refused, and a list that does
 * not look right fails the whole answer (VenueError MALFORMED_RESPONSE) instead of being half-used.
 * Field names: docs/live/BYBIT-INTEGRATION-REPORT.md §2.
 */
import { Decimal } from '../../common/decimal.ts';
import { VenueError } from '../errors.ts';
import type { InstrumentRules, KeyInfo, LiveCategory, LiveOrderState, LiveOrderType, LiveSide, VenueBalance, VenueExecution, VenueOrder, VenuePosition } from '../types.ts';

const DECIMAL = /^-?\d{1,30}(\.\d{1,30})?$/;
const UNSIGNED = /^\d{1,30}(\.\d{1,30})?$/;
const VENUE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const LINK_ID = /^[A-Za-z0-9_-]{0,36}$/;
const SYMBOL = /^[A-Z0-9]{2,30}$/;
const COIN = /^[A-Z0-9]{1,20}$/;
const MS = /^\d{10,16}$/;
const MAX_LIST = 1_000;

export function malformed(what: string): VenueError {
  return new VenueError('MALFORMED_RESPONSE', `Malformed venue response: ${what}`, { definitive: false });
}

export type Json = Record<string, unknown>;

export function obj(value: unknown, what: string): Json {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw malformed(`${what} is not an object`);
  return value as Json;
}

export function list(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) throw malformed(`${what} is not a list`);
  if (value.length > MAX_LIST) throw malformed(`${what} is too long`);
  return value;
}

function str(o: Json, key: string, pattern: RegExp, what: string): string {
  const v = o[key];
  if (typeof v !== 'string' || !pattern.test(v)) throw malformed(`${what}.${key}`);
  return v;
}

/** A decimal string the rest of the system can compute with (Decimal's precision); anything else is malformed. */
function dec(o: Json, key: string, what: string, unsigned = true): string {
  const v = str(o, key, unsigned ? UNSIGNED : DECIMAL, what);
  if (Decimal.tryParse(v) === null) throw malformed(`${what}.${key}`);
  return v;
}

/** '' or missing → null (e.g. avgPrice of an order without fills). */
function optDec(o: Json, key: string, what: string): string | null {
  const v = o[key];
  if (v === undefined || v === '' || v === null) return null;
  if (typeof v !== 'string' || !UNSIGNED.test(v) || Decimal.tryParse(v) === null) throw malformed(`${what}.${key}`);
  return v;
}

/** No trigger: missing, '' or any spelling of zero ('0', '0.00'); never a trigger at price 0. */
function optTrigger(o: Json, what: string): string | null {
  const v = o.triggerPrice;
  if (v === undefined || v === '') return null;
  const text = dec(o, 'triggerPrice', what);
  return Decimal.parse(text).isZero() ? null : text;
}

function ms(o: Json, key: string, what: string): number {
  const v = o[key];
  const text = typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : v;
  if (typeof text !== 'string' || !MS.test(text)) throw malformed(`${what}.${key}`);
  return Number(text);
}

function side(o: Json, what: string): LiveSide {
  const v = o.side;
  if (v === 'Buy') return 'BUY';
  if (v === 'Sell') return 'SELL';
  throw malformed(`${what}.side`);
}

function category(o: Json, what: string, fallback: LiveCategory | null): LiveCategory {
  const v = o.category ?? fallback;
  if (v === 'spot' || v === 'linear') return v;
  throw malformed(`${what}.category`);
}

/** Bybit orderStatus → local state (enum page, §2.3). Unknown values are refused, not guessed. */
export function mapOrderStatus(status: string): LiveOrderState | null {
  switch (status) {
    case 'New':
    case 'Triggered':
      return 'ACKED';
    case 'Untriggered':
      return 'UNTRIGGERED';
    case 'PartiallyFilled':
      return 'PARTIALLY_FILLED';
    case 'Filled':
      return 'FILLED';
    case 'Cancelled':
    case 'PartiallyFilledCanceled':
    case 'Deactivated':
      return 'CANCELLED';
    case 'Rejected':
      return 'REJECTED';
    default:
      return null;
  }
}

/** The documented envelope {retCode, retMsg, result, retExtInfo, time}. */
export interface Envelope {
  readonly retCode: number;
  readonly retMsg: string;
  readonly result: Json;
  readonly time: number | null;
}

export function parseEnvelope(text: string): Envelope {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw malformed('body is not JSON');
  }
  const o = obj(body, 'body');
  if (typeof o.retCode !== 'number' || !Number.isInteger(o.retCode)) throw malformed('retCode');
  if (typeof o.retMsg !== 'string') throw malformed('retMsg');
  const time = typeof o.time === 'number' && Number.isSafeInteger(o.time) ? o.time : null;
  if (o.retCode !== 0) return { retCode: o.retCode, retMsg: o.retMsg, result: {}, time };
  return { retCode: 0, retMsg: o.retMsg, result: obj(o.result, 'result'), time };
}

export function parseOrder(value: unknown, fallbackCategory: LiveCategory | null): VenueOrder {
  const o = obj(value, 'order');
  const venueStatus = str(o, 'orderStatus', /^[A-Za-z]{1,40}$/, 'order');
  const state = mapOrderStatus(venueStatus);
  if (state === null) throw malformed(`order.orderStatus ${venueStatus}`);
  const orderType = o.orderType;
  if (orderType !== 'Market' && orderType !== 'Limit') throw malformed('order.orderType');
  const reject = o.rejectReason;
  return {
    venueOrderId: str(o, 'orderId', VENUE_ID, 'order'),
    orderLinkId: str(o, 'orderLinkId', LINK_ID, 'order'),
    category: category(o, 'order', fallbackCategory),
    symbol: str(o, 'symbol', SYMBOL, 'order'),
    side: side(o, 'order'),
    orderType: (orderType === 'Market' ? 'MARKET' : 'LIMIT') satisfies LiveOrderType,
    price: dec(o, 'price', 'order'),
    qty: dec(o, 'qty', 'order'),
    venueStatus,
    state,
    avgPrice: optDec(o, 'avgPrice', 'order'),
    cumExecQty: dec(o, 'cumExecQty', 'order'),
    cumExecValue: dec(o, 'cumExecValue', 'order'),
    leavesQty: dec(o, 'leavesQty', 'order'),
    rejectReason: typeof reject === 'string' && reject !== '' && reject !== 'EC_NoError' ? reject.slice(0, 100) : null,
    triggerPrice: optTrigger(o, 'order'),
    createdTime: ms(o, 'createdTime', 'order'),
    updatedTime: ms(o, 'updatedTime', 'order'),
  };
}

export function parseExecution(value: unknown, fallbackCategory: LiveCategory | null): VenueExecution {
  const o = obj(value, 'execution');
  const fee = o.feeCurrency;
  if (fee !== undefined && fee !== '' && (typeof fee !== 'string' || !COIN.test(fee))) throw malformed('execution.feeCurrency');
  const maker = o.isMaker;
  if (typeof maker !== 'boolean') throw malformed('execution.isMaker');
  return {
    execId: str(o, 'execId', VENUE_ID, 'execution'),
    venueOrderId: str(o, 'orderId', VENUE_ID, 'execution'),
    orderLinkId: str(o, 'orderLinkId', LINK_ID, 'execution'),
    category: category(o, 'execution', fallbackCategory),
    symbol: str(o, 'symbol', SYMBOL, 'execution'),
    side: side(o, 'execution'),
    execPrice: dec(o, 'execPrice', 'execution'),
    execQty: dec(o, 'execQty', 'execution'),
    execValue: dec(o, 'execValue', 'execution'),
    // A rebate is a negative fee.
    execFee: dec(o, 'execFee', 'execution', false),
    feeCurrency: typeof fee === 'string' && fee !== '' ? fee : null,
    execType: str(o, 'execType', /^[A-Za-z]{1,40}$/, 'execution'),
    execTime: ms(o, 'execTime', 'execution'),
    isMaker: maker,
  };
}

/** wallet-balance (REST) and the `wallet` topic: one UNIFIED account entry with a coin list. */
export function parseWallet(accounts: unknown): VenueBalance[] {
  const out: VenueBalance[] = [];
  for (const a of list(accounts, 'wallet.list')) {
    const account = obj(a, 'wallet.account');
    if (account.accountType !== 'UNIFIED') continue;
    for (const c of list(account.coin, 'wallet.coin')) {
      const coin = obj(c, 'wallet.coin[]');
      out.push({
        coin: str(coin, 'coin', COIN, 'wallet.coin'),
        walletBalance: dec(coin, 'walletBalance', 'wallet.coin', false),
        locked: optDec(coin, 'locked', 'wallet.coin') ?? '0',
        equity: dec(coin, 'equity', 'wallet.coin', false),
        usdValue: coin.usdValue === '' || coin.usdValue === undefined ? null : dec(coin, 'usdValue', 'wallet.coin', false),
      });
    }
  }
  return out;
}

export function parsePosition(value: unknown, fallbackCategory: LiveCategory | null): VenuePosition {
  const o = obj(value, 'position');
  const s = o.side;
  const posSide = s === 'Buy' ? 'BUY' : s === 'Sell' ? 'SELL' : s === '' ? 'NONE' : null;
  if (posSide === null) throw malformed('position.side');
  const idx = o.positionIdx;
  if (typeof idx !== 'number' || ![0, 1, 2].includes(idx)) throw malformed('position.positionIdx');
  return {
    category: category(o, 'position', fallbackCategory),
    symbol: str(o, 'symbol', SYMBOL, 'position'),
    side: posSide,
    size: dec(o, 'size', 'position'),
    avgPrice: optDec(o, 'avgPrice', 'position') ?? optDec(o, 'entryPrice', 'position') ?? '0',
    markPrice: optDec(o, 'markPrice', 'position') ?? '0',
    unrealisedPnl: o.unrealisedPnl === '' ? '0' : dec(o, 'unrealisedPnl', 'position', false),
    positionIdx: idx,
    updatedTime: ms(o, 'updatedTime', 'position'),
  };
}

/** Parse the venue’s instrument limits before any order can be sent. */
export function parseInstrument(result: Json, wanted: { category: LiveCategory; symbol: string }): InstrumentRules {
  const item = list(result.list, 'instruments.list').map((i) => obj(i, 'instrument')).find((i) => i.symbol === wanted.symbol);
  if (item === undefined) throw new VenueError('INVALID_ORDER', `Instrument ${wanted.symbol} is not listed for ${wanted.category}`, { definitive: true });
  if (item.status !== 'Trading') throw new VenueError('INVALID_ORDER', `Instrument ${wanted.symbol} is not trading (${String(item.status)})`, { definitive: true });
  const lot = obj(item.lotSizeFilter, 'instrument.lotSizeFilter');
  const price = obj(item.priceFilter, 'instrument.priceFilter');
  const opt = (o: Json, key: string): string | null => (o[key] === undefined || o[key] === '' ? null : dec(o, key, 'instrument'));
  const positive = (o: Json, key: string): string => {
    const value = dec(o, key, 'instrument');
    if (!Decimal.parse(value).isPositive()) throw malformed(`instrument.${key} must be positive`);
    return value;
  };
  const spot = wanted.category === 'spot';
  const qtyStep = positive(lot, spot ? 'basePrecision' : 'qtyStep');
  return {
    category: wanted.category,
    symbol: str(item, 'symbol', SYMBOL, 'instrument'),
    baseCoin: str(item, 'baseCoin', COIN, 'instrument'),
    quoteCoin: str(item, 'quoteCoin', COIN, 'instrument'),
    tickSize: positive(price, 'tickSize'),
    qtyStep,
    // Bybit Spot deprecated minOrderQty. Enforce the quantity increment and quote amount instead.
    minQty: spot ? qtyStep : positive(lot, 'minOrderQty'),
    // Spot: maxLimitOrderQty / maxMarketOrderQty (changelog 2025-10-09) when present, else maxOrderQty.
    maxQty: (wanted.category === 'spot' ? opt(lot, 'maxLimitOrderQty') : null) ?? opt(lot, 'maxOrderQty'),
    maxMarketQty: wanted.category === 'spot' ? (opt(lot, 'maxMarketOrderQty') ?? opt(lot, 'maxOrderQty')) : opt(lot, 'maxMktOrderQty'),
    minNotional: spot ? positive(lot, 'minOrderAmt') : opt(lot, 'minNotionalValue'),
    maxNotional: wanted.category === 'spot' ? opt(lot, 'maxOrderAmt') : null,
  };
}

/** GET /v5/user/query-api (§2.6). Unknown permission groups are kept so that the validator can refuse them. */
export function parseKeyInfo(result: Json): KeyInfo {
  const apiKey = result.apiKey;
  if (typeof apiKey !== 'string' || !/^[A-Za-z0-9]{8,64}$/.test(apiKey)) throw malformed('apiKey');
  if (result.readOnly !== 0 && result.readOnly !== 1) throw malformed('readOnly');
  const perms = obj(result.permissions, 'permissions');
  const permissions: Record<string, string[]> = {};
  for (const [group, values] of Object.entries(perms)) {
    if (!/^[A-Za-z]{1,40}$/.test(group)) throw malformed('permissions key');
    permissions[group] = list(values, `permissions.${group}`).map((v) => {
      if (typeof v !== 'string' || v.length > 60) throw malformed(`permissions.${group}[]`);
      return v;
    });
  }
  const ips = list(result.ips ?? [], 'ips').map((ip) => {
    if (typeof ip !== 'string' || ip.length > 64) throw malformed('ips[]');
    return ip;
  });
  return { apiKey, readOnly: result.readOnly === 1, permissions, ips, uta: result.uta === 1, type: typeof result.type === 'number' ? result.type : null };
}

/** GET /v5/market/time → server time in ms. */
export function parseServerTime(envelope: Envelope): number {
  const nano = envelope.result.timeNano;
  if (typeof nano === 'string' && /^\d{16,22}$/.test(nano)) return Math.floor(Number(BigInt(nano) / 1_000_000n));
  const sec = envelope.result.timeSecond;
  if (typeof sec === 'string' && /^\d{9,12}$/.test(sec)) return Number(sec) * 1000;
  if (envelope.time !== null) return envelope.time;
  throw malformed('server time');
}
