import { Decimal } from '../common/decimal.ts';
import type { CandleInterval, IndependentSpotEvent, IndependentSpotTrade, MarketCandle } from '../contracts/api-types.ts';
import type { Database } from '../db/database.ts';
import { intervalMs } from '../market-data/candles.ts';

export function readSpotTrades(db: Database, symbol: string, before: string | null, limit: number) {
  const newest = before === null ? 9223372036854775807n : BigInt(before) - 1n;
  const rows = db.all<IndependentSpotTrade>(
    `SELECT CAST(seq AS TEXT) AS sequence, symbol,
       payload ->> '$.id' AS id, payload ->> '$.price' AS price,
       payload ->> '$.quantity' AS quantity, payload ->> '$.takerSide' AS takerSide,
       payload ->> '$.executedAt' AS executedAt
     FROM exchange_spot_outbox INDEXED BY exchange_spot_outbox_trades
     WHERE symbol = ? AND payload ->> '$.kind' = 'trade' AND seq <= ?
     ORDER BY seq DESC LIMIT ?`,
    symbol, newest, limit + 1,
  );
  const items = rows.slice(0, limit);
  return { items, nextCursor: rows.length > limit ? items.at(-1)!.sequence : null };
}

export function readSpotMarketEvents(db: Database, symbol: string, after: string, limit: number): IndependentSpotEvent[] {
  return db.all<IndependentSpotEvent>(
    `SELECT kind, CAST(seq AS TEXT) AS sequence, symbol, id, price, quantity, takerSide, executedAt
     FROM exchange_spot_market_events WHERE symbol = ? AND seq > ? ORDER BY seq LIMIT ?`,
    symbol, after, limit,
  ).map((event) => {
    if (event.kind === 'trade') return event;
    if (event.kind === 'book') return { kind: event.kind, symbol: event.symbol, sequence: event.sequence };
    throw new Error('Unknown independent spot market event');
  });
}

export function spotCandleStart(time: number, interval: CandleInterval): number {
  const step = intervalMs(interval);
  const offset = interval === '1w' ? 4 * intervalMs('1d') : 0; // UTC Monday
  return Math.floor((time - offset) / step) * step + offset;
}

export function readSpotCandles(db: Database, symbol: string, interval: CandleInterval, from: number, until: number) {
  const candles: MarketCandle[] = [];
  let current: MarketCandle | undefined;
  let volume = Decimal.ZERO;
  for (const trade of db.iterate<{ price: string; quantity: string; executedAt: number }>(
    'SELECT price, quantity, executed_at AS executedAt FROM exchange_spot_trades WHERE symbol = ? AND executed_at >= ? AND executed_at < ? ORDER BY executed_at, id',
    symbol, Math.max(0, from), until,
  )) {
    const openTime = spotCandleStart(trade.executedAt, interval);
    const size = Decimal.parse(trade.quantity);
    if (current === undefined || current.openTime !== openTime) {
      current = { openTime, open: trade.price, high: trade.price, low: trade.price, close: trade.price, volume: trade.quantity };
      candles.push(current);
      volume = size;
      continue;
    }
    const price = Decimal.parse(trade.price);
    if (price.gt(Decimal.parse(current.high))) current.high = trade.price;
    if (price.lt(Decimal.parse(current.low))) current.low = trade.price;
    current.close = trade.price;
    volume = volume.add(size);
    current.volume = volume.toString();
  }
  return { symbol, interval, from, until, candles };
}
