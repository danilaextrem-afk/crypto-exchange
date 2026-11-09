import type { JournalEntry, TradingPerformance } from '../../api/contracts';
import { exportFileName, parseTags, performanceQuestion, tagCloud } from '../analyticsModel';

describe('Phase 11 analytics and journal helpers', () => {
  it('the AI question carries the server figures and asks for no advice', () => {
    const p = { totals: { orders: 4, wins: 1, losses: 1, winRatePercent: '50', realizedPnl: '-2.4', fees: '1.2', profitFactor: '0.5' }, pairs: [{ symbol: 'BTCUSDT', sells: 2, wins: 1, losses: 1, realizedPnl: '-2.4' }] } as unknown as TradingPerformance;
    const q = performanceQuestion(p);
    expect(q.includes('прибыльных продаж 1, убыточных 1 (50%)')).toBe(true);
    expect(q.includes('BTCUSDT: продаж 2')).toBe(true);
    expect(q.includes('Без советов')).toBe(true);
  });

  it('tags: split by commas, lower case, no repeats; the cloud is sorted by use', () => {
    expect(parseTags(' Пробой, свинг;пробой  #Новости ,')).toEqual(['пробой', 'свинг', 'новости']);
    const e = (tags: string[]) => ({ tags }) as unknown as JournalEntry;
    expect(tagCloud([e(['b', 'a']), e(['a']), e([])])).toEqual(['a', 'b']);
    expect(exportFileName(new Date('2026-11-09T12:00:00Z'))).toBe('veltrix-demo-journal-2026-11-09.csv');
  });
});
