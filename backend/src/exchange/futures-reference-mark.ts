import { Decimal } from '../common/decimal.ts';
import type { Database } from '../db/database.ts';
import { readSpotTrades } from './spot-market-history.ts';

const RECENT_TRADES = 15;
const MIN_OBSERVATIONS = 3;
const FRESHNESS_MS = 60_000;

export type OfflineFuturesReferenceMark =
  | { state: 'UNAVAILABLE'; reason: 'CONTRACT_NOT_CONFIGURED' | 'INSUFFICIENT_SPOT_TRADES' | 'INVALID_EVIDENCE' }
  | {
    state: 'AVAILABLE';
    source: 'INDEPENDENT_SPOT';
    spotSymbol: string;
    price: string;
    asOf: number;
    tradeSequences: string[];
  };

/** Observable sandbox reference for the configured contract. This value grants no permission to liquidate. */
export function readOfflineFuturesReferenceMark(db: Database, asOf: number): OfflineFuturesReferenceMark {
  if (!Number.isSafeInteger(asOf) || asOf < 0) throw new RangeError('Invalid futures mark time');
  const record = db.get<{ rules: string }>('SELECT rules FROM exchange_futures_rules WHERE id = 1');
  if (!record) return { state: 'UNAVAILABLE', reason: 'CONTRACT_NOT_CONFIGURED' };
  const rules = JSON.parse(record.rules) as { symbol?: string; minPrice?: string; maxPrice?: string };
  const spotSymbol = /^([A-Z0-9]{2,16}USDT)-PERP$/.exec(rules.symbol ?? '')?.[1];
  const min = Decimal.tryParse(rules.minPrice);
  const max = Decimal.tryParse(rules.maxPrice);
  if (!spotSymbol || !min?.isPositive() || !max?.gt(min)) {
    return { state: 'UNAVAILABLE', reason: 'INVALID_EVIDENCE' };
  }

  const recent = readSpotTrades(db, spotSymbol, null, RECENT_TRADES).items;
  const observations: { price: Decimal; sequence: string }[] = [];
  const fillIds = new Set<string>();
  for (const trade of recent) {
    if (!Number.isSafeInteger(trade.executedAt) || trade.executedAt < 0 || trade.executedAt > asOf) {
      return { state: 'UNAVAILABLE', reason: 'INVALID_EVIDENCE' };
    }
    if (asOf - trade.executedAt >= FRESHNESS_MS) continue;
    const price = Decimal.tryParse(trade.price);
    const size = Decimal.tryParse(trade.quantity);
    if (!price?.isPositive() || !size?.isPositive() || fillIds.has(trade.id)) {
      return { state: 'UNAVAILABLE', reason: 'INVALID_EVIDENCE' };
    }
    // The outbox is a projection. Require the authoritative fill and settled command before using it as risk evidence.
    const fill = db.get(
      `SELECT 1 FROM exchange_spot_trades t JOIN exchange_spot_commands c ON c.seq = t.taker_seq
       JOIN exchange_spot_outbox o ON o.symbol = t.symbol AND o.command_seq = t.taker_seq
       WHERE t.id = ? AND CAST(t.id AS TEXT) = ? AND t.symbol = ? AND o.seq = ?
         AND t.price = ? AND t.quantity = ? AND t.executed_at = ? AND c.result IS NOT NULL AND c.symbol = t.symbol`,
      trade.id, trade.id, spotSymbol, trade.sequence, trade.price, trade.quantity, trade.executedAt,
    );
    if (fill === undefined) return { state: 'UNAVAILABLE', reason: 'INVALID_EVIDENCE' };
    fillIds.add(trade.id);
    observations.push({ price, sequence: trade.sequence });
  }
  if (observations.length < MIN_OBSERVATIONS) {
    return { state: 'UNAVAILABLE', reason: 'INSUFFICIENT_SPOT_TRADES' };
  }

  const byPrice = [...observations].sort((a, b) => a.price.cmp(b.price));
  // Use a committed print as the median. An even sample uses the lower central print.
  const selected = byPrice[Math.floor((byPrice.length - 1) / 2)]!.price;
  if (selected.lt(min) || selected.gt(max)) return { state: 'UNAVAILABLE', reason: 'INVALID_EVIDENCE' };
  return {
    state: 'AVAILABLE', source: 'INDEPENDENT_SPOT', spotSymbol, price: selected.toString(), asOf,
    tradeSequences: observations.map(({ sequence }) => sequence),
  };
}
