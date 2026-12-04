import { compare, parseDecimal } from '../features/converter/utils/decimal.ts';
import type { Decimal } from '../features/converter/utils/decimal.ts';
import { independentSpotSequence } from './independentSpotAccount.ts';

export interface IndependentSpotMarket {
  readonly symbol: string;
  readonly tickSize: string;
  readonly qtyStep: string;
  readonly minQty: string;
  readonly minNotional: string;
  readonly makerFeePercent?: string;
  readonly takerFeePercent?: string;
  readonly base: string;
  readonly quote: string;
}

/** Default only on first entry; a disappeared/unknown pair requires an explicit selection. */
export function selectIndependentSpotMarket(markets: readonly IndependentSpotMarket[], requested?: string): IndependentSpotMarket | undefined {
  return requested === undefined ? markets[0] : markets.find((market) => market.symbol === requested);
}

export interface IndependentSpotLevel {
  readonly price: string;
  readonly quantity: string;
}

export interface IndependentSpotBook {
  readonly symbol: string;
  readonly sequence: string;
  readonly serverTime: number;
  readonly bids: readonly IndependentSpotLevel[];
  readonly asks: readonly IndependentSpotLevel[];
}

const assetCode = /^[A-Z0-9]{1,16}$/;
const decimal = /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/;

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function asset(value: unknown): value is string {
  return typeof value === 'string' && assetCode.test(value);
}

function feePercent(value: unknown): value is string {
  // Bounded non-negative decimal percentages, at most 100.
  return typeof value === 'string' && /^(?:100(?:\.0{1,24})?|(?:0|[1-9][0-9]?)(?:\.[0-9]{1,24})?)$/.test(value);
}

function amount(value: unknown): value is string {
  return typeof value === 'string' && decimal.test(value) && /[1-9]/.test(value);
}

export function parseIndependentSpotMarkets(value: unknown): IndependentSpotMarket[] | null {
  const entries = object(value)?.items;
  if (!Array.isArray(entries)) return null;
  const result: IndependentSpotMarket[] = [];
  const seen = new Set<string>();
  for (const raw of entries) {
    const row = object(raw);
    if (!row || !asset(row.base) || !asset(row.quote) || row.base === row.quote ||
        row.symbol !== row.base + row.quote || row.state !== 'AVAILABLE' ||
        !amount(row.tickSize) || !amount(row.qtyStep) || !amount(row.minQty) ||
        typeof row.minNotional !== 'string' || !decimal.test(row.minNotional) ||
        seen.has(row.symbol)) return null;
    const feesPresent = row.makerFeePercent !== undefined || row.takerFeePercent !== undefined;
    if (feesPresent && (!feePercent(row.makerFeePercent) || !feePercent(row.takerFeePercent))) return null;
    seen.add(row.symbol);
    result.push({ symbol: row.symbol, base: row.base, quote: row.quote, tickSize: row.tickSize,
      qtyStep: row.qtyStep, minQty: row.minQty, minNotional: row.minNotional,
      ...(feePercent(row.makerFeePercent) && feePercent(row.takerFeePercent)
        ? { makerFeePercent: row.makerFeePercent, takerFeePercent: row.takerFeePercent } : {}) });
  }
  return result;
}

function levels(value: unknown, ascending: boolean): IndependentSpotLevel[] | null {
  if (!Array.isArray(value)) return null;
  const result: IndependentSpotLevel[] = [];
  let previous: Decimal | undefined;
  for (const raw of value) {
    const row = object(raw);
    if (!row || !amount(row.price) || !amount(row.quantity) || row.price.length > 100 || row.quantity.length > 100) return null;
    const price = parseDecimal(row.price)!;
    if (previous && compare(price, previous) !== (ascending ? 1 : -1)) return null;
    previous = price;
    result.push({ price: row.price, quantity: row.quantity });
  }
  return result;
}

export function parseIndependentSpotBook(value: unknown, symbol: string): IndependentSpotBook | null {
  const row = object(value);
  if (!row || row.symbol !== symbol ||
      (row.sequence !== '0' && !independentSpotSequence(row.sequence)) ||
      typeof row.serverTime !== 'number' || !Number.isSafeInteger(row.serverTime) ||
      row.serverTime <= 0 || row.serverTime >= 8.64e15) return null;
  const bids = levels(row.bids, false);
  const asks = levels(row.asks, true);
  if (!bids || !asks || (bids[0] && asks[0] &&
      compare(parseDecimal(bids[0].price)!, parseDecimal(asks[0].price)!) >= 0)) return null;
  return { symbol, sequence: row.sequence, serverTime: row.serverTime, bids, asks };
}

export interface SpotExecution {
  id: string;
  price: string;
  quantity: string;
  takerSide: 'BUY' | 'SELL';
  executedAt: number;
}

export function parseSpotExecutions(value: unknown, symbol: string, limit = 5): SpotExecution[] | null {
  const rows = object(value)?.items;
  if (!Array.isArray(rows) || rows.length > limit) return null;
  const result: SpotExecution[] = [];
  const ids = new Set<string>();
  for (const entry of rows) {
    const row = object(entry);
    if (!row || row.symbol !== symbol || typeof row.id !== 'string' || !row.id || ids.has(row.id) ||
        !amount(row.price) || !amount(row.quantity) || (row.takerSide !== 'BUY' && row.takerSide !== 'SELL') ||
        typeof row.executedAt !== 'number' || !Number.isSafeInteger(row.executedAt) ||
        row.executedAt <= 0 || row.executedAt >= 8.64e15) return null;
    ids.add(row.id);
    result.push({ id: row.id, price: row.price, quantity: row.quantity, takerSide: row.takerSide, executedAt: row.executedAt });
  }
  return result;
}

export interface SpotTradePage {
  items: SpotExecution[];
  nextCursor: string | null;
}

/** The cursor is an outbox sequence, not the trade ID or a timestamp. */
export function parseSpotTradePage(value: unknown, symbol: string, limit: number, before: string | null): SpotTradePage | null {
  const body = object(value);
  if (!body || !Array.isArray(body.items) || !Number.isInteger(limit) || limit < 1 || limit > 200 ||
      (before !== null && !independentSpotSequence(before)) ||
      (body.nextCursor !== null && !independentSpotSequence(body.nextCursor))) return null;
  const items = parseSpotExecutions(value, symbol, limit);
  if (!items) return null;
  let previous = before;
  for (const raw of body.items) {
    const seq = object(raw)?.sequence;
    if (!independentSpotSequence(seq) || (previous !== null && BigInt(seq) >= BigInt(previous))) return null;
    previous = seq;
  }
  if (body.nextCursor !== null && (items.length !== limit || body.nextCursor !== previous)) return null;
  return { items, nextCursor: body.nextCursor };
}
