import { Decimal } from '../common/decimal.ts';
import type { Level } from '../order-book/order-book.ts';

/** Bybit V5 public spot order book message, already validated and converted to Decimals. */
export interface OrderBookMessage {
  readonly kind: 'orderbook';
  readonly type: 'snapshot' | 'delta';
  readonly updateId: number;
  readonly seq: number | null;
  readonly exchangeTs: number;
  readonly bids: readonly Level[];
  readonly asks: readonly Level[];
}

export type BybitMessage =
  | OrderBookMessage
  | { readonly kind: 'pong' }
  | { readonly kind: 'subscribe'; readonly success: boolean; readonly message: string }
  | { readonly kind: 'other' }
  | { readonly kind: 'invalid'; readonly reason: string };

const MAX_RAW_LENGTH = 1_000_000;
const MAX_LEVELS_PER_MESSAGE = 1_000;

export function topicFor(depth: number, symbol: string): string {
  return `orderbook.${depth}.${symbol}`;
}

export function buildSubscribeMessage(topic: string): string {
  return JSON.stringify({ op: 'subscribe', args: [topic] });
}

export function buildPingMessage(): string {
  return JSON.stringify({ op: 'ping' });
}

/** Bybit documents `ts`/`u` as numbers, but its spot example shows `ts` as a string: accept both, strictly. */
function asSafeInteger(value: unknown): number | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : null;
  if (typeof value === 'string' && /^\d{1,16}$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseLevels(value: unknown, side: string): Level[] | string {
  if (!Array.isArray(value)) return `${side} is not an array`;
  if (value.length > MAX_LEVELS_PER_MESSAGE) return `${side} has too many levels`;
  const levels: Level[] = [];
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length < 2) return `${side} entry is malformed`;
    const price = Decimal.tryParse(entry[0]);
    const size = Decimal.tryParse(entry[1]);
    if (price === null || size === null) return `${side} entry is not a decimal string`;
    if (!price.isPositive()) return `${side} price must be positive`;
    if (size.isNegative()) return `${side} size must not be negative`;
    levels.push({ price, size });
  }
  return levels;
}

/**
 * Parses one raw WebSocket text frame. Never throws: malformed input is returned as
 * `{ kind: 'invalid' }` so the caller can decide to resynchronise.
 */
export function parseBybitMessage(raw: string, topic: string, symbol: string): BybitMessage {
  if (raw.length > MAX_RAW_LENGTH) return { kind: 'invalid', reason: 'message too large' };
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { kind: 'invalid', reason: 'not valid JSON' };
  }
  if (!isRecord(json)) return { kind: 'invalid', reason: 'not a JSON object' };

  if (typeof json.topic === 'string') {
    if (json.topic !== topic) return { kind: 'other' };
    const type = json.type;
    if (type !== 'snapshot' && type !== 'delta') return { kind: 'invalid', reason: 'unknown order book type' };
    const data = json.data;
    if (!isRecord(data)) return { kind: 'invalid', reason: 'missing data' };
    if (data.s !== symbol) return { kind: 'invalid', reason: 'symbol mismatch' };
    const updateId = asSafeInteger(data.u);
    if (updateId === null || updateId < 0) return { kind: 'invalid', reason: 'bad update id' };
    const exchangeTs = asSafeInteger(json.ts);
    if (exchangeTs === null || exchangeTs <= 0) return { kind: 'invalid', reason: 'bad timestamp' };
    const seq = asSafeInteger(data.seq);
    const bids = parseLevels(data.b, 'bids');
    if (typeof bids === 'string') return { kind: 'invalid', reason: bids };
    const asks = parseLevels(data.a, 'asks');
    if (typeof asks === 'string') return { kind: 'invalid', reason: asks };
    return { kind: 'orderbook', type, updateId, seq, exchangeTs, bids, asks };
  }

  if (json.op === 'subscribe') {
    return { kind: 'subscribe', success: json.success === true, message: typeof json.ret_msg === 'string' ? json.ret_msg : '' };
  }
  if (json.op === 'pong' || json.ret_msg === 'pong') return { kind: 'pong' };
  return { kind: 'other' };
}
