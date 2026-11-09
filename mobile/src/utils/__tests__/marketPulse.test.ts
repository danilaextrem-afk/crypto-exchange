import type { Coin } from '../../types/market';
import { marketPulse } from '../marketPulse';

const coin = (symbol: string, change: number | null, volume: number | null = 1): Coin => ({ id: symbol.toLowerCase(), symbol, name: symbol, imageUrl: null, priceUsd: 1, change24hPercent: change, marketCapUsd: 1, volume24hUsd: volume, rank: 1 });

describe('Phase 11 market pulse', () => {
  it('gainers, losers, volume and movers; stablecoins and missing figures are left out', () => {
    const p = marketPulse([coin('BTC', 2, 50), coin('ETH', -4, 30), coin('SOL', 9, 10), coin('USDT', 0.4, 99), coin('XRP', null, 5), coin('DOGE', -1, null)], 2);
    expect(p.gainers.map((c) => c.symbol)).toEqual(['SOL', 'BTC']);
    expect(p.losers.map((c) => c.symbol)).toEqual(['ETH', 'DOGE']);
    expect(p.volume.map((c) => c.symbol)).toEqual(['USDT', 'BTC']);
    expect(p.movers.map((c) => c.symbol)).toEqual(['SOL', 'ETH']);
  });
  it('a flat market has no gainers or losers', () => {
    expect(marketPulse([coin('BTC', 0), coin('ETH', 0)]).gainers).toEqual([]);
  });
});
