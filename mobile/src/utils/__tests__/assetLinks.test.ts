import type { TradingPairView } from '../../api/contracts';
import { coinForPair, pairForCoin } from '../assetLinks';

const pair = (symbol: string, baseAsset: string, coinId: string | null): TradingPairView => ({
  symbol,
  baseAsset,
  quoteAsset: 'USDT',
  coinId,
  tickSize: '0.01',
  quantityStep: '0.0001',
  minQuantity: '0.0001',
  rulesSource: 'config',
});

const PAIRS = [pair('BTCUSDT', 'BTC', 'bitcoin'), pair('ETHUSDT', 'ETH', 'ethereum'), pair('FOOUSDT', 'FOO', null)];

describe('asset links (Phase 4: coin ↔ DEMO pair by CoinGecko id)', () => {
  it('links a coin to its pair by id', () => {
    expect(pairForCoin(PAIRS, 'ethereum')?.symbol).toBe('ETHUSDT');
    expect(pairForCoin(PAIRS, 'bitcoin')?.symbol).toBe('BTCUSDT');
  });

  it('does not link a look-alike token that shares the ticker', () => {
    // CoinGecko has many tokens with the ticker "ETH" (bridged, wrapped, scams).
    expect(pairForCoin(PAIRS, 'ethereum-wormhole')).toBe(undefined);
    expect(pairForCoin(PAIRS, 'eth')).toBe(undefined);
  });

  it('a pair without a coin id links to no coin page, and nothing matches undefined', () => {
    expect(coinForPair(PAIRS, 'FOOUSDT')).toBeNull();
    expect(pairForCoin(PAIRS, undefined)).toBe(undefined);
    expect(pairForCoin(undefined, 'bitcoin')).toBe(undefined);
    expect(pairForCoin(PAIRS, '')).toBe(undefined);
  });

  it('finds the coin page of a trading pair', () => {
    expect(coinForPair(PAIRS, 'BTCUSDT')).toBe('bitcoin');
    expect(coinForPair(PAIRS, 'XRPUSDT')).toBeNull();
    expect(coinForPair(PAIRS, undefined)).toBeNull();
  });
});
