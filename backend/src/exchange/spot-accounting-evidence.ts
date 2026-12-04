import { Decimal } from '../common/decimal.ts';
import type { Database } from '../db/database.ts';
import { isSpotSequence } from './spot-command-queue.ts';
import type { SpotInstrument } from './spot-settlement.ts';

const EXECUTION_LIMIT = 200;
const JOURNAL_LIMIT = 4096;
type Market = Pick<SpotInstrument, 'symbol' | 'base' | 'quote'>;
type Bucket = 'AVAILABLE' | 'LOCKED';
type Execution = {
  id: string; orderId: string; symbol: string; side: 'BUY' | 'SELL'; role: 'maker' | 'taker';
  price: string; quantity: string; fee: string; executedAt: number; takerSeq: string; orderSymbol: string;
};
type Journal = {
  reference: string; asset: string; from_account: string; from_bucket: string;
  to_account: string; to_bucket: string; amount: string;
};
type Reason = 'HISTORY_LIMIT' | 'UNKNOWN_MARKET' | 'UNSUPPORTED_JOURNAL' | 'JOURNAL_MISMATCH' | 'BALANCE_MISMATCH' | 'INVALID_DATA';
const fail = (reason: Reason) => ({ kind: 'unavailable' as const, reason });
function add(map: Map<string, Decimal>, key: string, amount: Decimal): void {
  map.set(key, (map.get(key) ?? Decimal.ZERO).add(amount));
}
function equal(a: Map<string, Decimal>, b: Map<string, Decimal>): boolean {
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    if (!(a.get(key) ?? Decimal.ZERO).eq(b.get(key) ?? Decimal.ZERO)) return false;
  }
  return true;
}
const key = (...parts: string[]) => JSON.stringify(parts);
const commandRef = /^command:[1-9][0-9]{0,18}$/;
const userBucket = (bucket: string): bucket is Bucket => bucket === 'AVAILABLE' || bucket === 'LOCKED';

/**
 * Caller-owned read-only accounting evidence. All reads share the same SQLite transaction.
 * Only signup grants and current sandbox settlement semantics are supported. Neither the
 * user nor a truncated execution page can assert completeness; unknown funding is rejected.
 */
export function readSpotAccountingEvidence(db: Database, userId: string, markets: readonly Market[], symbol: string, now: () => number) {
  return db.transaction(() => {
    const market = markets.find(row => row.symbol === symbol);
    if (!market) return fail('UNKNOWN_MARKET');
    const bySymbol = new Map(markets.map(row => [row.symbol, row]));
    const assets = new Set(markets.flatMap(row => [row.base, row.quote]));
    const serverTime = now();
    if (!Number.isSafeInteger(serverTime) || serverTime < 0 || serverTime > 8.64e15) return fail('INVALID_DATA');
    const journal = db.all<Journal>(
      `SELECT reference, asset, from_account, from_bucket, to_account, to_bucket, amount FROM exchange_spot_journal
       WHERE from_account = ? OR to_account = ? LIMIT ?`, userId, userId, JOURNAL_LIMIT + 1);
    if (journal.length > JOURNAL_LIMIT) return fail('HISTORY_LIMIT');
    const history = db.all<Execution>(
      `SELECT CAST(t.id AS TEXT) AS id, CAST(o.seq AS TEXT) AS orderId, t.symbol, o.symbol AS orderSymbol, o.side,
        CASE WHEN t.maker_seq = o.seq THEN 'maker' ELSE 'taker' END AS role,
        t.price, t.quantity, CASE WHEN t.maker_seq = o.seq THEN t.maker_fee ELSE t.taker_fee END AS fee,
        t.executed_at AS executedAt, CAST(t.taker_seq AS TEXT) AS takerSeq
       FROM exchange_spot_orders o JOIN exchange_spot_trades t ON t.maker_seq = o.seq OR t.taker_seq = o.seq
       WHERE o.account_id = ? ORDER BY t.id DESC LIMIT ?`, userId, EXECUTION_LIMIT + 1);
    if (history.length > EXECUTION_LIMIT) return fail('HISTORY_LIMIT');

    const expected = new Map<string, Decimal>();
    const actual = new Map<string, Decimal>();
    const buckets = new Map<string, Decimal>();
    const opening = new Map<string, Decimal>();
    const executions: Array<Omit<Execution, 'takerSeq' | 'orderSymbol'> & { feeAsset: string }> = [];
    const tradeIds = new Set<string>();
    for (const trade of history) {
      const tradedMarket = bySymbol.get(trade.symbol);
      const quantity = Decimal.tryParse(trade.quantity), price = Decimal.tryParse(trade.price), fee = Decimal.tryParse(trade.fee);
      if (!tradedMarket) return fail('UNKNOWN_MARKET');
      if (trade.orderSymbol !== trade.symbol || !isSpotSequence(trade.id) || !isSpotSequence(trade.orderId) || !quantity?.isPositive() || !price?.isPositive() || !fee || fee.isNegative() || tradeIds.has(trade.id) ||
          !Number.isSafeInteger(trade.executedAt) || trade.executedAt < 0 || trade.executedAt > serverTime ||
          (trade.side !== 'BUY' && trade.side !== 'SELL')) return fail('INVALID_DATA');
      tradeIds.add(trade.id);
      const reference = 'command:' + trade.takerSeq;
      if (!commandRef.test(reference)) return fail('INVALID_DATA');
      const buy = trade.side === 'BUY';
      const feeAsset = buy ? tradedMarket.base : tradedMarket.quote;
      const debitedAsset = buy ? tradedMarket.quote : tradedMarket.base;
      const notional = price.mul(quantity);
      const grossCredit = buy ? quantity : notional;
      if (fee.gt(grossCredit)) return fail('INVALID_DATA');
      add(expected, key(reference, feeAsset, 'credit'), grossCredit.sub(fee));
      add(expected, key(reference, debitedAsset, 'debit'), buy ? notional : quantity);
      if (trade.symbol === symbol) {
        const { takerSeq: _, orderSymbol: _orderSymbol, ...execution } = trade;
        executions.push({ ...execution, feeAsset });
      }
    }
    for (const row of journal) {
      const amount = Decimal.tryParse(row.amount);
      if (!amount?.isPositive() || !assets.has(row.asset)) return fail('UNSUPPORTED_JOURNAL');
      const debit = row.from_account === userId, credit = row.to_account === userId;
      if (debit) {
        if (!userBucket(row.from_bucket)) return fail('UNSUPPORTED_JOURNAL');
        add(buckets, key(row.asset, row.from_bucket), amount.neg());
      }
      if (credit) {
        if (!userBucket(row.to_bucket)) return fail('UNSUPPORTED_JOURNAL');
        add(buckets, key(row.asset, row.to_bucket), amount);
      }
      if (debit && credit) {
        if (!commandRef.test(row.reference) || row.from_bucket === row.to_bucket) return fail('UNSUPPORTED_JOURNAL');
        continue; // reservation/release, not a disposal
      }
      if (credit && row.from_account === '@sandbox' && row.from_bucket === 'ISSUANCE' && row.to_bucket === 'AVAILABLE') {
        const signup = markets.some(m => (row.asset === m.base && row.reference === `signup:${userId}:${m.symbol}:base`) ||
          (row.asset === m.quote && row.reference === `signup:${userId}:${m.symbol}:quote`));
        if (!signup || opening.has(row.asset)) return fail('UNSUPPORTED_JOURNAL');
        opening.set(row.asset, amount);
        continue;
      }
      if (!commandRef.test(row.reference) || row.from_bucket !== 'LOCKED' || row.to_bucket !== 'AVAILABLE' || (!debit && !credit)) {
        return fail('UNSUPPORTED_JOURNAL');
      }
      add(actual, key(row.reference, row.asset, credit ? 'credit' : 'debit'), amount);
    }
    if (!equal(expected, actual)) return fail('JOURNAL_MISMATCH');
    const persisted = new Map<string, Decimal>();
    for (const row of db.all<{ asset: string; bucket: string; amount: string }>(
      'SELECT asset, bucket, amount FROM exchange_spot_balances WHERE account_id = ?', userId)) {
      const amount = Decimal.tryParse(row.amount);
      if (!assets.has(row.asset) || !userBucket(row.bucket) || !amount || amount.isNegative()) return fail('BALANCE_MISMATCH');
      persisted.set(key(row.asset, row.bucket), amount);
    }
    if (!equal(buckets, persisted)) return fail('BALANCE_MISMATCH');
    const closingQuantity = (persisted.get(key(market.base, 'AVAILABLE')) ?? Decimal.ZERO)
      .add(persisted.get(key(market.base, 'LOCKED')) ?? Decimal.ZERO).toString();
    const initial = opening.get(market.base);
    const tradeMark = db.get<{ price: string; executedAt: number }>(
      'SELECT price, executed_at AS executedAt FROM exchange_spot_trades WHERE symbol = ? ORDER BY id DESC LIMIT 1', symbol);
    return { kind: 'ready' as const, evidence: {
      market: { symbol, base: market.base, quote: market.quote }, verifiedCompleteHistory: true as const,
      openingLots: initial ? [{ quantity: initial.toString(), quoteCost: null }] : [],
      executions: { items: executions, nextCursor: null }, closingQuantity, serverTime,
      mark: tradeMark ? { symbol, ...tradeMark } : null,
    } };
  });
}
