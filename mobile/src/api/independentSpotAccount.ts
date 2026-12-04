export interface IndependentSpotBalance {
  readonly asset: string;
  readonly available: string;
  readonly locked: string;
}

export type IndependentSpotOrderStatus = 'OPEN' | 'PARTIALLY_FILLED' | 'FILLED' | 'CANCELLED';

export interface IndependentSpotOrder {
  readonly id: string;
  readonly symbol: string;
  readonly side: 'BUY' | 'SELL';
  readonly limitPrice: string;
  readonly quantity: string;
  readonly filledQuantity: string;
  readonly remainingQuantity: string;
  readonly cancelledQuantity: string;
  readonly timeInForce: 'GTC' | 'IOC' | 'FOK' | 'POST_ONLY';
  readonly status: IndependentSpotOrderStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface IndependentSpotOrderPage {
  readonly items: readonly IndependentSpotOrder[];
  readonly nextCursor: string | null;
}

const decimal = /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/;
const asset = /^[A-Z0-9]{2,24}$/;
const maxSequence = '9223372036854775807';

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function amount(value: unknown): value is string {
  return typeof value === 'string' && decimal.test(value);
}

function timestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
}

/** Signed-64-bit positive order IDs and cursors. Never round-trip via Number. */
export function independentSpotSequence(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value) &&
    (value.length < maxSequence.length || value <= maxSequence);
}

function strictlyBefore(value: string, before: string): boolean {
  return value.length < before.length || (value.length === before.length && value < before);
}

export function parseIndependentSpotBalances(value: unknown): IndependentSpotBalance[] | null {
  const body = record(value);
  if (!body || !timestamp(body.serverTime) || !Array.isArray(body.balances)) return null;
  const seen = new Set<string>();
  const result: IndependentSpotBalance[] = [];
  for (const raw of body.balances) {
    const row = record(raw);
    if (!row || row.account !== 'spot' || typeof row.asset !== 'string' || !asset.test(row.asset) ||
        seen.has(row.asset) || !amount(row.available) || !amount(row.locked) || row.available.length > 100 || row.locked.length > 100) return null;
    seen.add(row.asset);
    result.push({ asset: row.asset, available: row.available, locked: row.locked });
  }
  return result;
}

export function parseIndependentSpotOrders(value: unknown, before: string | null, limit: number): IndependentSpotOrderPage | null {
  const body = record(value);
  if (!body || !Array.isArray(body.items) || body.items.length > limit ||
      (body.nextCursor !== null && !independentSpotSequence(body.nextCursor))) return null;
  const items: IndependentSpotOrder[] = [];
  let previous = before;
  for (const value of body.items) {
    const row = record(value);
    if (!row || !independentSpotSequence(row.id) || (previous !== null && !strictlyBefore(row.id, previous)) ||
        typeof row.symbol !== 'string' || !asset.test(row.symbol) || row.type !== 'LIMIT' ||
        (row.side !== 'BUY' && row.side !== 'SELL') ||
        !amount(row.limitPrice) || !amount(row.quantity) || !amount(row.filledQuantity) ||
        !amount(row.remainingQuantity) || !amount(row.cancelledQuantity) ||
        (row.status !== 'OPEN' && row.status !== 'PARTIALLY_FILLED' && row.status !== 'FILLED' && row.status !== 'CANCELLED') ||
        (row.timeInForce !== 'GTC' && row.timeInForce !== 'IOC' && row.timeInForce !== 'FOK' && row.timeInForce !== 'POST_ONLY') ||
        !timestamp(row.createdAt) || !timestamp(row.updatedAt)) return null;
    previous = row.id;
    items.push({
      id: row.id, symbol: row.symbol, side: row.side, limitPrice: row.limitPrice, quantity: row.quantity,
      filledQuantity: row.filledQuantity, remainingQuantity: row.remainingQuantity, cancelledQuantity: row.cancelledQuantity,
      timeInForce: row.timeInForce, status: row.status, createdAt: row.createdAt, updatedAt: row.updatedAt,
    });
  }
  if (body.nextCursor !== null && (items.length !== limit || body.nextCursor !== items.at(-1)?.id)) return null;
  return { items, nextCursor: body.nextCursor };
}

export interface IndependentSpotMark {
  readonly symbol: string;
  readonly base: string;
  readonly price: string | null;
  readonly executedAt: number | null;
}

export interface IndependentSpotValuation {
  readonly quoteAsset: string;
  readonly marks: readonly IndependentSpotMark[];
}

function parseIndependentSpotValuation(value: unknown, balances: readonly IndependentSpotBalance[]): IndependentSpotValuation | null {
  const body = record(value);
  if (!body || typeof body.quoteAsset !== 'string' || !asset.test(body.quoteAsset) ||
      !Array.isArray(body.marks) || body.marks.length < 1 || body.marks.length > 8) return null;
  const quoteAsset = body.quoteAsset;
  const seen = new Set([quoteAsset]);
  const marks: IndependentSpotMark[] = [];
  for (const entry of body.marks) {
    const mark = record(entry);
    if (!mark || typeof mark.base !== 'string' || !asset.test(mark.base) || seen.has(mark.base) ||
        mark.symbol !== mark.base + quoteAsset ||
        !((mark.price === null && mark.executedAt === null) ||
          (amount(mark.price) && mark.price.length <= 100 && /[1-9]/.test(mark.price) && timestamp(mark.executedAt)))) return null;
    seen.add(mark.base);
    marks.push({ symbol: mark.symbol, base: mark.base, price: mark.price as string | null, executedAt: mark.executedAt as number | null });
  }
  // The marks and balances are a single snapshot of exactly the configured sandbox assets.
  if (balances.length !== seen.size || balances.some(balance => !seen.has(balance.asset))) return null;
  return { quoteAsset, marks };
}

export interface IndependentSpotAccountView {
  readonly balances: IndependentSpotBalance[];
  readonly orders: IndependentSpotOrderPage;
  readonly serverTime: number;
  readonly valuation: IndependentSpotValuation | null;
}

export function parseIndependentSpotAccountView(value: unknown, limit: number): IndependentSpotAccountView | null {
  const body = record(value);
  if (!body || !timestamp(body.serverTime)) return null;
  const balances = parseIndependentSpotBalances(body);
  const orders = parseIndependentSpotOrders(body.orders, null, limit);
  if (balances === null || orders === null) return null;
  // Older RC3 servers may omit the additive field. Never synthesize a quote.
  const valuation = body.valuation === undefined ? null : parseIndependentSpotValuation(body.valuation, balances);
  if (body.valuation !== undefined && valuation === null) return null;
  return { balances, orders, serverTime: body.serverTime, valuation };
}

export interface IndependentSpotExecution {
  readonly id: string;
  readonly orderId: string;
  readonly symbol: string;
  readonly side: 'BUY' | 'SELL';
  readonly role: 'maker' | 'taker';
  readonly price: string;
  readonly quantity: string;
  readonly fee: string;
  readonly feeAsset: string;
  readonly executedAt: number;
}

export interface IndependentSpotExecutionPage {
  readonly items: readonly IndependentSpotExecution[];
  readonly nextCursor: string | null;
}

export interface IndependentSpotExecutionFilter {
  readonly symbol?: string;
  readonly side?: IndependentSpotExecution['side'];
  readonly role?: IndependentSpotExecution['role'];
}

export function validSpotExecutionFilter(filter: IndependentSpotExecutionFilter): boolean {
  return (filter.symbol === undefined || (typeof filter.symbol === 'string' && asset.test(filter.symbol))) &&
    (filter.side === undefined || filter.side === 'BUY' || filter.side === 'SELL') &&
    (filter.role === undefined || filter.role === 'maker' || filter.role === 'taker');
}

/** Private executions carry trade IDs (not public outbox cursors). */
export function parseIndependentSpotExecutions(value: unknown, before: string | null, limit: number, filter: IndependentSpotExecutionFilter = {}): IndependentSpotExecutionPage | null {
  const body = record(value);
  if (!body || !validSpotExecutionFilter(filter) || !Number.isInteger(limit) || limit < 1 || limit > 200 ||
      (before !== null && !independentSpotSequence(before)) || !Array.isArray(body.items) ||
      body.items.length > limit || (body.nextCursor !== null && !independentSpotSequence(body.nextCursor))) return null;
  let previous = before;
  const items: IndependentSpotExecution[] = [];
  for (const raw of body.items) {
    const row = record(raw);
    if (!row || !independentSpotSequence(row.id) || !independentSpotSequence(row.orderId) ||
        (previous !== null && !strictlyBefore(row.id, previous)) || typeof row.symbol !== 'string' || !asset.test(row.symbol) ||
        (row.side !== 'BUY' && row.side !== 'SELL') || (row.role !== 'maker' && row.role !== 'taker') ||
        !amount(row.price) || !/[1-9]/.test(row.price) || !amount(row.quantity) || !/[1-9]/.test(row.quantity) ||
        !amount(row.fee) || row.price.length > 100 || row.quantity.length > 100 || row.fee.length > 100 ||
        typeof row.feeAsset !== 'string' || !/^[A-Z0-9]{1,16}$/.test(row.feeAsset) ||
        !timestamp(row.executedAt) ||
        (filter.symbol !== undefined && row.symbol !== filter.symbol) ||
        (filter.side !== undefined && row.side !== filter.side) ||
        (filter.role !== undefined && row.role !== filter.role)) return null;
    previous = row.id;
    items.push({ id: row.id, orderId: row.orderId, symbol: row.symbol, side: row.side, role: row.role,
      price: row.price, quantity: row.quantity, fee: row.fee, feeAsset: row.feeAsset, executedAt: row.executedAt });
  }
  if (body.nextCursor !== null && (items.length !== limit || body.nextCursor !== previous)) return null;
  return { items, nextCursor: body.nextCursor };
}
