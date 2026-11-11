import type { LiquiditySourceView, LiquidityView } from '../../api/contracts';
import { delayText, deviationText, qualitySummary, sourceNote, sourceSpoken, STATUS_LABEL } from '../priceSourcesModel';

const row = (over: Partial<LiquiditySourceView>): LiquiditySourceView => ({ id: 'okx', name: 'OKX', role: 'reference', venueSymbol: 'BTC-USDT', status: 'live', bid: '60003', ask: '60009', mid: '60006', deviationPercent: '0.0096', ageMs: 300, latencyMs: 120, failures: 0, lastError: null, ...over });
const view = (over: Partial<LiquidityView>): LiquidityView => ({ symbol: 'BTCUSDT', baseAsset: 'BTC', quoteAsset: 'USDT', sources: [], consensus: { mid: '60006', sources: 3 }, executionDeviationPercent: '-0.0096', quality: 'ok', maxDeviationPercent: '1', guard: 'warn', updatedAt: 1, ...over });

describe('priceSources', () => {
  it('formats deviation and delay for people', () => {
    expect([deviationText('0.0096'), deviationText('-2.4405'), deviationText('0'), deviationText(null), deviationText('abc')]).toEqual(['+0,01 %', '−2,44 %', '0,00 %', '—', '—']);
    expect([delayText(120), delayText(1400), delayText(null)]).toEqual(['120 мс', '1,4 с', '—']);
  });

  it('says what each source is for', () => {
    expect(sourceNote(row({ id: 'execution', role: 'execution', name: 'Bybit' }))).toBe('заявки исполняются здесь');
    expect(sourceNote(row({}))).toBe('BTC-USDT');
    expect(sourceNote(row({ status: 'unsupported', venueSymbol: 'SOL-USDT' }))).toBe('нет пары SOL-USDT');
    expect(sourceNote(row({ status: 'down', failures: 4 }))).toBe('не отвечает · попыток 4');
    expect(sourceNote(row({ status: 'connecting' }))).toBe('ждём ответ');
    expect(Object.keys(STATUS_LABEL).sort()).toEqual(['connecting', 'down', 'live', 'stale', 'unsupported']);
  });

  it('gives one verdict: agrees, deviates (and what happens to orders), nothing to compare with', () => {
    expect(qualitySummary(view({}))).toEqual({ tone: 'positive', title: 'Цена сходится с другими биржами', text: 'Отклонение от медианы 3 бирж: −0,01 % при допуске 1,00 %.' });
    const warn = qualitySummary(view({ quality: 'deviation', executionDeviationPercent: '2.99' }));
    expect(warn.tone).toBe('negative');
    expect(warn.text).toBe('Отклонение +2,99 % — больше допуска 1,00 %. Проверьте цену перед заявкой.');
    expect(qualitySummary(view({ quality: 'deviation', executionDeviationPercent: '2.99', guard: 'block' })).text).toBe('Отклонение +2,99 % — больше допуска 1,00 %. Новые заявки по паре приостановлены, пока цена не вернётся.');
    expect(qualitySummary(view({ quality: 'insufficient', executionDeviationPercent: null, consensus: { mid: null, sources: 0 } })).text).toBe('Сейчас ни одна биржа для сравнения не на связи.');
    expect(qualitySummary(view({ quality: 'insufficient', executionDeviationPercent: null, consensus: { mid: '1', sources: 2 } })).title).toBe('Сравнить не с чем');
  });

  it('reads a row aloud with the role first', () => {
    expect(sourceSpoken(row({}), 'USDT')).toBe('OKX, для сравнения: На связи, покупка 60003, продажа 60009 USDT, отличие от цены исполнения +0,01 %');
    expect(sourceSpoken(row({ id: 'execution', role: 'execution', name: 'Bybit', deviationPercent: null }), 'USDT')).toBe('Bybit, источник исполнения: На связи, покупка 60003, продажа 60009 USDT');
    expect(sourceSpoken(row({ status: 'down', bid: null, ask: null, deviationPercent: null }), 'USDT')).toBe('OKX, для сравнения: Нет связи, цены нет');
  });
});
