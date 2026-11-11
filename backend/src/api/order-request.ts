import { Decimal } from '../common/decimal.ts';
import { AppError, ErrorCodes } from '../common/errors.ts';
import { badRequest } from '../common/validate.ts';
import type { OrderSide } from '../contracts/api-types.ts';
import type { PlaceOcoInput, PlaceOrderInput } from '../demo-trading/demo-ledger.ts';

/** Request validation for POST /v1/demo/orders (no Node.js-specific imports). */

const CLIENT_ORDER_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const SYMBOL_RE = /^[A-Z0-9]{4,20}$/;
const ORDER_FIELDS = new Set(['clientOrderId', 'symbol', 'side', 'type', 'quantity', 'maxSlippagePercent', 'limitPrice', 'stopPrice', 'expiresAt']);
const OCO_FIELDS = new Set(['clientOrderId', 'symbol', 'side', 'quantity', 'maxSlippagePercent', 'limitPrice', 'stopPrice', 'stopLimitPrice']);
const TYPES = new Set(['MARKET', 'LIMIT', 'STOP_MARKET', 'STOP_LIMIT', 'TAKE_PROFIT']);

function price(value: unknown, field: string): Decimal {
  if (typeof value !== 'string') throw new AppError(ErrorCodes.INVALID_PRICE, `${field} must be a decimal string, e.g. "59000.5"`, 400, { field });
  const parsed = Decimal.tryParse(value);
  if (parsed === null) throw new AppError(ErrorCodes.INVALID_PRICE, `${field} must be a plain decimal string, e.g. "59000.5"`, 400, { field });
  return parsed;
}

function common(record: Record<string, unknown>): { clientOrderId: string; symbol: string | null; side: OrderSide; quantity: Decimal; slippage: Decimal | null } {
  const { clientOrderId, symbol, side, quantity, maxSlippagePercent } = record;
  if (typeof clientOrderId !== 'string' || !CLIENT_ORDER_ID_RE.test(clientOrderId)) throw badRequest('clientOrderId must be 8-64 characters: letters, digits, "_" or "-"');
  if (symbol !== undefined && (typeof symbol !== 'string' || !SYMBOL_RE.test(symbol))) throw badRequest('symbol must look like "BTCUSDT"');
  if (side !== 'BUY' && side !== 'SELL') throw badRequest('side must be "BUY" or "SELL"');
  if (typeof quantity !== 'string') throw new AppError(ErrorCodes.INVALID_QUANTITY, 'quantity must be a decimal string, e.g. "0.001"', 400);
  const qty = Decimal.tryParse(quantity);
  if (qty === null) throw new AppError(ErrorCodes.INVALID_QUANTITY, 'quantity must be a plain decimal string, e.g. "0.001"', 400);
  let slippage: Decimal | null = null;
  if (maxSlippagePercent !== undefined) {
    slippage = typeof maxSlippagePercent === 'string' ? Decimal.tryParse(maxSlippagePercent) : null;
    if (slippage === null) throw badRequest('maxSlippagePercent must be a decimal string, e.g. "0.5"');
  }
  return { clientOrderId, symbol: typeof symbol === 'string' ? symbol : null, side: side as OrderSide, quantity: qty, slippage };
}

/** POST /v1/demo/orders/oco */
export function parsePlaceOco(body: unknown): PlaceOcoInput {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw badRequest('Body must be a JSON object');
  const record = body as Record<string, unknown>;
  const unknown = Object.keys(record).filter((key) => !OCO_FIELDS.has(key));
  if (unknown.length > 0) throw badRequest('Unknown fields in request', { fields: unknown.slice(0, 10) });
  const c = common(record);
  return {
    clientOrderId: c.clientOrderId,
    symbol: c.symbol,
    side: c.side,
    quantity: c.quantity,
    maxSlippagePercent: c.slippage,
    limitPrice: price(record.limitPrice, 'limitPrice'),
    stopPrice: price(record.stopPrice, 'stopPrice'),
    stopLimitPrice: record.stopLimitPrice === undefined ? null : price(record.stopLimitPrice, 'stopLimitPrice'),
  };
}

export { badRequest };

/** Strict validation. Numbers must be decimal strings (no floats for money). */
export function parsePlaceOrder(body: unknown): PlaceOrderInput {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw badRequest('Body must be a JSON object');
  const record = body as Record<string, unknown>;
  const unknown = Object.keys(record).filter((key) => !ORDER_FIELDS.has(key));
  if (unknown.length > 0) throw badRequest('Unknown fields in request', { fields: unknown.slice(0, 10) });
  const c = common(record);
  const { type, limitPrice, stopPrice } = record;
  if (type !== undefined && (typeof type !== 'string' || !TYPES.has(type))) throw badRequest('type must be one of MARKET, LIMIT, STOP_MARKET, STOP_LIMIT, TAKE_PROFIT');
  const orderType = (type ?? 'MARKET') as NonNullable<PlaceOrderInput['type']>;
  const needsLimit = orderType === 'LIMIT' || orderType === 'STOP_LIMIT';
  const needsStop = orderType === 'STOP_MARKET' || orderType === 'STOP_LIMIT' || orderType === 'TAKE_PROFIT';
  if (!needsLimit && limitPrice !== undefined) throw badRequest(`limitPrice is not used by ${orderType} orders`);
  if (!needsStop && stopPrice !== undefined) throw badRequest(`stopPrice is only used by STOP_MARKET, STOP_LIMIT and TAKE_PROFIT orders`);
  const { expiresAt } = record;
  if (expiresAt !== undefined && expiresAt !== null) {
    if (orderType !== 'LIMIT') throw badRequest('expiresAt is only used by LIMIT orders');
    if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= 0) throw badRequest('expiresAt must be a time in milliseconds since 1970 (integer)');
  }
  return {
    clientOrderId: c.clientOrderId,
    symbol: c.symbol,
    side: c.side,
    quantity: c.quantity,
    maxSlippagePercent: c.slippage,
    type: orderType,
    limitPrice: needsLimit ? price(limitPrice, 'limitPrice') : null,
    stopPrice: needsStop ? price(stopPrice, 'stopPrice') : null,
    expiresAt: typeof expiresAt === 'number' ? expiresAt : null,
  };
}
