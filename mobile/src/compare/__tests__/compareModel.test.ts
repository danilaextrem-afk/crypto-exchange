import { buildComparison, orderCoins, parseCompareIds, positionInRange, toggleCompare, turnoverPercent } from '../compareModel';
import type { Coin } from '../../types/market';

const coin = (over: Partial<Coin> & { id: string }): Coin => ({
  symbol: over.id.slice(0, 3).toUpperCase(),
  name: over.id,
  imageUrl: null,
  priceUsd: 100,
  change24hPercent: 1.5,
  marketCapUsd: 1_000_000_000,
  volume24hUsd: 50_000_000,
  rank: 10,
  high24hUsd: 110,
  low24hUsd: 90,
  change7dPercent: -2,
  ...over,
});

describe('comparison: ids from a link', () => {
  it('keeps valid unique CoinGecko ids, at most 3, in order', () => {
    expect(parseCompareIds('bitcoin,ethereum,bitcoin,solana,cardano')).toEqual(['bitcoin', 'ethereum', 'solana']);
    expect(parseCompareIds(' Bitcoin , ../etc, <x>,ethereum')).toEqual(['bitcoin', 'ethereum']);
    expect(parseCompareIds(undefined)).toEqual([]);
    expect(parseCompareIds(['bitcoin', 'ethereum'])).toEqual(['bitcoin', 'ethereum']);
  });

  it('toggling adds up to the limit and removes', () => {
    expect(toggleCompare(['a1', 'b2'], 'c3')).toEqual(['a1', 'b2', 'c3']);
    expect(toggleCompare(['a1', 'b2', 'c3'], 'd4')).toEqual(['a1', 'b2', 'c3']);
    expect(toggleCompare(['a1', 'b2', 'c3'], 'b2')).toEqual(['a1', 'c3']);
  });
});

describe('comparison: rows', () => {
  it('shows facts per coin in the chosen order; missing data stays «—», never 0', () => {
    const rows = buildComparison([coin({ id: 'bitcoin', priceUsd: 60000.5, change24hPercent: 2.345 }), coin({ id: 'tiny', marketCapUsd: null, rank: null, change7dPercent: null, high24hUsd: null })]);
    const row = (key: string) => rows.find((r) => r.key === key)?.cells.map((c) => c.text);
    expect(row('price')?.[0]).toBe('$60 000,50');
    expect(row('change24h')?.[0]).toBe('+2,35%');
    expect(row('marketCap')?.[1]).toBe('—');
    expect(row('rank')).toEqual(['#10', '—']);
    expect(row('change7d')?.[1]).toBe('—');
    expect(row('turnover')?.[1]).toBe('—');
    expect(row('range')?.[1]).toBe('—');
    expect(rows.find((r) => r.key === 'change7d')?.cells[0]?.sign).toBe(-1);
    expect(rows.find((r) => r.key === 'change7d')?.cells[1]?.sign).toBeNull();
  });

  it('turnover and the position in the daily range are computed, clamped and safe', () => {
    expect(turnoverPercent(coin({ id: 'x1' }))).toBe(5);
    expect(turnoverPercent(coin({ id: 'x2', marketCapUsd: 0 }))).toBeNull();
    expect(positionInRange(coin({ id: 'x3' }))).toBe(50);
    expect(positionInRange(coin({ id: 'x4', priceUsd: 120 }))).toBe(100);
    expect(positionInRange(coin({ id: 'x5', high24hUsd: 90, low24hUsd: 90 }))).toBeNull();
  });

  it('coins the source did not return are reported as missing, not invented', () => {
    const { coins, missing } = orderCoins(['ethereum', 'nope', 'bitcoin'], [coin({ id: 'bitcoin' }), coin({ id: 'ethereum' })]);
    expect(coins.map((c) => c.id)).toEqual(['ethereum', 'bitcoin']);
    expect(missing).toEqual(['nope']);
  });
});
