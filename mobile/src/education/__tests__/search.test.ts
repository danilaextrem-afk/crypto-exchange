import { LESSONS } from '../content';
import { searchLessons } from '../search';

describe('lesson search', () => {
  it('returns nothing for an empty query', () => {
    expect(searchLessons('   ', LESSONS)).toEqual([]);
  });
  it('finds lessons by title, ranks title hits first', () => {
    const r = searchLessons('стакан', LESSONS);
    expect(r.length > 1).toBe(true);
    expect(r[0]!.title.toLowerCase()).toContain('стакан');
  });
  it('is case and ё insensitive and needs all words', () => {
    expect(searchLessons('OCO', LESSONS).map((l) => l.id)).toContain('orders-oco');
    expect(searchLessons('ОТМЕНА частичное', LESSONS).map((l) => l.id)).toContain('orders-partial-cancel');
    expect(searchLessons('стакан фишинг', LESSONS)).toEqual([]);
  });
  it('searches tags and body', () => {
    expect(searchLessons('seed', LESSONS).map((l) => l.id)).toContain('crypto-wallets-keys');
    expect(searchLessons('аутентификатор', LESSONS).map((l) => l.id)).toContain('platform-security');
  });
  it('returns an empty list when nothing matches', () => {
    expect(searchLessons('zzzzqqq', LESSONS)).toEqual([]);
  });
});
