import { coinQuestion, compareQuestion } from '../askAbout';
import type { Coin } from '../../types/market';

const btc: Coin = { id: 'bitcoin', symbol: 'BTC', name: 'Bitcoin', imageUrl: null, priceUsd: 60000, change24hPercent: 1.234, marketCapUsd: 1.2e12, volume24hUsd: 3.4e10, rank: 1, change7dPercent: null };

describe('questions to the AI from market screens', () => {
  it('carry the facts with source and time, and ask for no forecasts', () => {
    const q = coinQuestion(btc, new Date(2026, 10, 8, 14, 5));
    expect(q).toContain('Bitcoin (BTC)');
    expect(q).toContain('$60 000,00');
    expect(q).toContain('+1,23%');
    expect(q).toContain('$1,20 трлн');
    expect(q).toContain('данные CoinGecko на 14:05');
    expect(q).toContain('Без прогнозов');
    expect(q.includes('за 7 дней')).toBe(false); // a missing 7-day change is left out, not shown as 0
  });

  it('a missing value is «—», never 0', () => {
    expect(coinQuestion({ ...btc, marketCapUsd: null })).toContain('капитализация —');
  });

  it('comparison names every coin', () => {
    const q = compareQuestion([btc, { ...btc, id: 'ethereum', symbol: 'ETH', name: 'Ethereum', change7dPercent: -3 }]);
    expect(q).toContain('Bitcoin (BTC)');
    expect(q).toContain('Ethereum (ETH)');
    expect(q).toContain('за 7 дней −3,00%');
    expect(q).toContain('что покупать');
  });
});
