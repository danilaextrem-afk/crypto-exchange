import { Decimal } from '../common/decimal.ts';
import { AppError, ErrorCodes } from '../common/errors.ts';
import { badRequest } from '../common/validate.ts';
import type { CloseInput, OpenInput } from './futures-service.ts';
import { FUTURES_SIDES, MAX_LEVERAGE, MIN_LEVERAGE, isValidLeverage } from './futures-math.ts';
import type { FuturesSide } from './futures-math.ts';

/** Request validation of the futures API. Money and quantities are decimal strings, never JSON numbers. */
const KEY_RE = /^[A-Za-z0-9_-]{8,64}$/;
const SYMBOL_RE = /^[A-Z0-9]{4,20}$/;

function decimal(value: unknown, field: string, code: typeof ErrorCodes.INVALID_REQUEST | typeof ErrorCodes.INVALID_QUANTITY = ErrorCodes.INVALID_REQUEST): Decimal {
  const parsed = typeof value === 'string' ? Decimal.tryParse(value) : null;
  if (parsed === null) throw new AppError(code, `${field} must be a plain decimal string, e.g. "100.5"`, 400, { field });
  return parsed;
}

function side(value: unknown): FuturesSide {
  if (typeof value !== 'string' || !(FUTURES_SIDES as readonly string[]).includes(value)) throw badRequest('side must be "LONG" or "SHORT"');
  return value as FuturesSide;
}

function symbolOf(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !SYMBOL_RE.test(value)) throw badRequest('symbol must look like "BTCUSDT"');
  return value;
}

function leverageOf(value: unknown): number {
  const n = typeof value === 'string' && /^\d{1,3}$/.test(value) ? Number(value) : value;
  if (typeof n !== 'number' || !isValidLeverage(n)) throw badRequest(`leverage must be an integer from ${MIN_LEVERAGE} to ${MAX_LEVERAGE}`);
  return n;
}

function object(body: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw badRequest('Body must be a JSON object');
  const record = body as Record<string, unknown>;
  const unknown = Object.keys(record).filter((k) => !allowed.includes(k));
  if (unknown.length > 0) throw badRequest('Unknown fields in request', { fields: unknown.slice(0, 10) });
  return record;
}

function key(value: unknown): string {
  if (typeof value !== 'string' || !KEY_RE.test(value)) throw badRequest('clientRequestId must be 8-64 characters: letters, digits, "_" or "-"');
  return value;
}

export function parseFuturesOpen(body: unknown): OpenInput {
  const r = object(body, ['clientRequestId', 'symbol', 'side', 'leverage', 'margin']);
  return { clientRequestId: key(r.clientRequestId), symbol: symbolOf(r.symbol), side: side(r.side), leverage: leverageOf(r.leverage), margin: decimal(r.margin, 'margin') };
}

export function parseFuturesClose(body: unknown, positionId: string): CloseInput {
  const r = object(body, ['clientRequestId', 'quantity']);
  return { clientRequestId: key(r.clientRequestId), positionId, quantity: r.quantity === undefined || r.quantity === null ? null : decimal(r.quantity, 'quantity', ErrorCodes.INVALID_QUANTITY) };
}

export function parseFuturesPreview(url: URL): { symbol: string | null; side: FuturesSide; leverage: number; margin: Decimal } {
  const q = url.searchParams;
  return { symbol: symbolOf(q.get('symbol') ?? undefined), side: side(q.get('side')), leverage: leverageOf(q.get('leverage')), margin: decimal(q.get('margin'), 'margin') };
}
