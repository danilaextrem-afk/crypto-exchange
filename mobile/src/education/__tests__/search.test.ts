import { FAQ, FAQ_GROUPS, LESSONS } from '../content';
import { searchFaq, searchLessons } from '../search';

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

describe('FAQ search', () => {
  it('returns nothing for an empty query or no match', () => {
    expect(searchFaq(' ', FAQ, FAQ_GROUPS)).toEqual([]);
    expect(searchFaq('zzzzqqq', FAQ, FAQ_GROUPS)).toEqual([]);
  });
  it('finds entries by question words, ranking question hits first', () => {
    const r = searchFaq('ликвидац', FAQ, FAQ_GROUPS);
    expect(r[0]!.id).toBe('faq-futures-liquidation');
    expect(r.length > 1).toBe(true);
  });
  it('matches the group title and the answer, ё and case insensitive', () => {
    expect(searchFaq('СООБЩЕСТВО', FAQ, FAQ_GROUPS).some((f) => f.group === 'community')).toBe(true);
    expect(searchFaq('аутентификатор', FAQ, FAQ_GROUPS).map((f) => f.id)).toContain('faq-account-2fa');
    expect(searchFaq('passkeys веб', FAQ, FAQ_GROUPS).map((f) => f.id)).toContain('faq-account-passkeys');
  });
  it('lessons and FAQ both answer the same query', () => {
    expect(searchLessons('ликвидация', LESSONS).map((l) => l.id)).toContain('risks-futures-sim');
    expect(searchFaq('ликвидация', FAQ, FAQ_GROUPS).length > 0).toBe(true);
  });
  it('finds the new lessons', () => {
    expect(searchLessons('bollinger', LESSONS).map((l) => l.id)).toContain('orders-chart-reading');
    expect(searchLessons('лента сделок', LESSONS).map((l) => l.id)).toContain('platform-terminal-panels');
  });
});
