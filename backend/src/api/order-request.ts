import { Decimal } from '../common/decimal.ts';
import { AppError, ErrorCodes } from '../common/errors.ts';
import { badRequest } from '../common/validate.ts';
import type { OrderSide } from '../contracts/api-types.ts';
import type { PlaceOrderInput } from '../demo-trading/demo-ledger.ts';

/** Request validation for POST /v1/demo/orders (no Node.js-specific imports). */

const CLIENT_ORDER_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const SYMBOL_RE = /^[A-Z0-9]{4,20}$/;
const ORDER_FIELDS = new Set(['clientOrderId', 'symbol', 'side', 'type', 'quantity', 'maxSlippagePercent', 'limitPrice']);

export { badRequest };

/** Strict validation. Numbers must be decimal strings (no floats for money). */
export function parsePlaceOrder(body: unknown): PlaceOrderInput {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw badRequest('Body must be a JSON object');
  const record = body as Record<string, unknown>;
  const unknown = Object.keys(record).filter((key) => !ORDER_FIELDS.has(key));
  if (unknown.length > 0) throw badRequest('Unknown fields in request', { fields: unknown.slice(0, 10) });
  const { clientOrderId, symbol, side, type, quantity, maxSlippagePercent, limitPrice } = record;
  if (typeof clientOrderId !== 'string' || !CLIENT_ORDER_ID_RE.test(clientOrderId)) {
    throw badRequest('clientOrderId must be 8-64 characters: letters, digits, "_" or "-"');
  }
  if (symbol !== undefined && (typeof symbol !== 'string' || !SYMBOL_RE.test(symbol))) throw badRequest('symbol must look like "BTCUSDT"');
  if (side !== 'BUY' && side !== 'SELL') throw badRequest('side must be "BUY" or "SELL"');
  if (type !== undefined && type !== 'MARKET' && type !== 'LIMIT') throw badRequest('type must be "MARKET" or "LIMIT"');
  const orderType = type === 'LIMIT' ? 'LIMIT' : 'MARKET';
  let price: Decimal | null = null;
  if (orderType === 'LIMIT') {
    if (typeof limitPrice !== 'string') throw new AppError(ErrorCodes.INVALID_PRICE, 'limitPrice must be a decimal string for LIMIT orders, e.g. "59000.5"', 400);
    price = Decimal.tryParse(limitPrice);
    if (price === null) throw new AppError(ErrorCodes.INVALID_PRICE, 'limitPrice must be a plain decimal string, e.g. "59000.5"', 400);
  } else if (limitPrice !== undefined) {
    throw badRequest('limitPrice is only allowed for LIMIT orders');
  }
  if (typeof quantity !== 'string') throw new AppError(ErrorCodes.INVALID_QUANTITY, 'quantity must be a decimal string, e.g. "0.001"', 400);
  const qty = Decimal.tryParse(quantity);
  if (qty === null) throw new AppError(ErrorCodes.INVALID_QUANTITY, 'quantity must be a plain decimal string, e.g. "0.001"', 400);
  let slippage: Decimal | null = null;
  if (maxSlippagePercent !== undefined) {
    slippage = typeof maxSlippagePercent === 'string' ? Decimal.tryParse(maxSlippagePercent) : null;
    if (slippage === null) throw badRequest('maxSlippagePercent must be a decimal string, e.g. "0.5"');
  }
  return { clientOrderId, symbol: typeof symbol === 'string' ? symbol : null, side: side as OrderSide, quantity: qty, maxSlippagePercent: slippage, type: orderType, limitPrice: price };
}
