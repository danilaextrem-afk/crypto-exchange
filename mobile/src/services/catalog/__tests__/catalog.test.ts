import { matchesCatalog, products } from '../catalog.ts';

describe('product catalog search', () => {
  test('matches case-insensitive asset names and compact symbols', () => {
    expect(matchesCatalog(' BIT btc ', 'Bitcoin', 'BTC')).toBe(true);
    expect(matchesCatalog('ETH', 'Bitcoin', 'BTC')).toBe(false);
  });

  test('supports Russian spelling and multiword product queries', () => {
    expect(matchesCatalog('счет без', 'Счёт', 'Безопасность')).toBe(true);
    expect(matchesCatalog('страхование', 'Счёт', 'Безопасность')).toBe(false);
  });

  test('unreleased financial products have no navigation action', () => {
    expect(products.find((item) => item.title === 'P2P')?.route).toBe(undefined);
    expect(products.find((item) => item.title === 'Конвертер')?.route).toBe('/converter');
  });
});
