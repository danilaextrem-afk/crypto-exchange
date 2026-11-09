/**
 * Phase 11: AI trading intelligence through the EXISTING gateway — what the model receives. Indicators,
 * market figures and the user's statistics are computed by the server and attached only when the
 * question needs them; without data the context says so.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { bollinger, buildAssistantContext, ema, rsi, sma, topicsOf } from '../src/ai/assistant-context.ts';
import type { ContextSources } from '../src/ai/assistant-context.ts';
import type { DemoOrder, MarketCandle, TradingPerformance } from '../src/contracts/api-types.ts';
import { pairIntelligence } from '../src/market-data/intelligence.ts';

const closesToCandles = (closes: number[]): MarketCandle[] => closes.map((c, i) => ({ openTime: i * 3_600_000, open: String(c), high: String(c), low: String(c), close: String(c), volume: '1', turnover: '0' }) as MarketCandle);

function sources(over: Partial<ContextSources> = {}): ContextSources {
  return {
    now: 1_794_000_000_000,
    pairs: ['BTCUSDT', 'ETHUSDT'],
    staleAfterMs: 5000,
    quote: (symbol) => ({ symbol, ask: '100', bid: '99', ageMs: 0 }),
    day: () => null,
    candles: () => ({ candles: closesToCandles(Array.from({ length: 40 }, (_, i) => 100 + i)), ageMs: 1000 }),
    account: () => ({ quoteAsset: 'USDT', cash: '9000', cashLocked: '0', initialBalance: '10000', positions: [], equity: '9000', totalPnl: '-1000' }),
    orders: () => [],
    ...over,
  };
}

const perf: TradingPerformance = {
  mode: 'DEMO',
  totals: { orders: 6, buys: 3, sells: 3, volume: '1800', fees: '1.8', realizedPnl: '-12.5', wins: 1, losses: 2, winRatePercent: '33.33', averageWin: '4', averageLoss: '-8.25', profitFactor: '0.24', bestTrade: '4', worstTrade: '-9', unrealizedPnl: '3', totalPnl: '-9.5' },
  pairs: [{ symbol: 'BTCUSDT', bought: '0.03', sold: '0.03', orders: 6, buys: 3, sells: 3, volume: '1800', fees: '1.8', realizedPnl: '-12.5', wins: 1, losses: 2, winRatePercent: '33.33', averageWin: '4', averageLoss: '-8.25', profitFactor: '0.24', bestTrade: '4', worstTrade: '-9' }],
  feesByDay: [],
  funding: [],
  payoutsSupported: false,
  recentTrades: [],
  generatedAt: 0,
};

describe('Phase 11: indicators computed on the server', () => {
  it('RSI, SMA, EMA, Bollinger on known series', () => {
    assert.equal(rsi(Array.from({ length: 20 }, (_, i) => i + 1)), 100, 'only gains');
    assert.equal(rsi(Array.from({ length: 20 }, () => 5)), 50, 'flat');
    const mixed = rsi(Array.from({ length: 30 }, (_, i) => (i % 2 === 0 ? 10 : 11)))!;
    assert.ok(mixed > 45 && mixed < 55, `equal ups and downs ≈ 50 (Wilder smoothing): ${mixed}`);
    assert.equal(rsi([1, 2, 3]), null, 'too few candles');
    assert.equal(sma([1, 2, 3, 4], 2), 3.5);
    assert.equal(ema([2, 2, 2, 2], 3), 2);
    assert.deepEqual(bollinger(Array.from({ length: 20 }, () => 7)), [7, 7, 7]);
  });
});

describe('Phase 11: what the assistant receives', () => {
  it('new topics are detected only when asked', () => {
    assert.deepEqual([...topicsOf('Как у меня статистика сделок, какой винрейт?')].sort(), ['account', 'performance']);
    assert.ok(topicsOf('Что показывает RSI на моём графике?').has('indicators'));
    assert.ok(topicsOf('Сделай сводку по рынку, есть аномалии?').has('market'));
    const risk = topicsOf('Какой риск у моего стоп-лосса?');
    assert.ok(risk.has('risk') && risk.has('account'));
    assert.equal(topicsOf('Что такое ликвидность?').size, 0);
  });

  it('indicators of the chart on the screen are computed and labelled «not a forecast»; without a chart there are none', () => {
    const withChart = buildAssistantContext('Что говорит RSI?', { symbol: 'BTCUSDT', interval: '1h' }, sources());
    assert.match(withChart, /RSI 14: 100\.0 \(зона «перекупленности»/);
    assert.match(withChart, /MA 7: 136\.00; MA 25: 127\.00/);
    assert.match(withChart, /не прогноз/);
    const noChart = buildAssistantContext('Что говорит RSI?', {}, sources());
    assert.match(noChart, /не открыл график пары — значений нет/);
    assert.doesNotMatch(noChart, /RSI 14:/);
  });

  it('the user\'s statistics come from the server; with no trades it says so; not attached to unrelated questions', () => {
    const text = buildAssistantContext('Проанализируй мою статистику', {}, sources({ performance: () => perf }));
    assert.match(text, /доля прибыльных 33\.33%; реализованный результат -12\.5/);
    assert.match(text, /- BTCUSDT: продаж 3, прибыльных 1, убыточных 2/);
    const empty = buildAssistantContext('Проанализируй мою статистику', {}, sources({ performance: () => ({ ...perf, totals: { ...perf.totals, orders: 0 }, pairs: [] }) }));
    assert.match(empty, /Сделок ещё не было: статистики нет/);
    assert.doesNotMatch(buildAssistantContext('Что такое спред?', {}, sources({ performance: () => perf })), /Результаты торговли/);
  });

  it('market overview: every pair with its figures and anomalies; a pair without data is NO DATA', () => {
    const closes = Array.from({ length: 60 }, (_, i) => 100 + (i % 2 === 0 ? 0.1 : -0.1));
    closes.push(108, 108.5);
    const btc = pairIntelligence({ symbol: 'BTCUSDT', candles: closesToCandles(closes), candlesFetchedAt: 1, ticker: null, stale: false });
    const text = buildAssistantContext('Сводка по рынку?', {}, sources({ intelligence: (s) => (s === 'BTCUSDT' ? btc : null) }));
    assert.match(text, /- BTCUSDT \(Bybit, свечи 1 ч: 61\).*аномалии: Последний час: движение вверх/);
    assert.match(text, /- ETHUSDT: НЕТ ДАННЫХ\./);
  });

  it('risk: open stop / take-profit / OCO orders are listed with the rule «explain, do not advise»', () => {
    const order = { symbol: 'BTCUSDT', side: 'SELL', type: 'STOP_MARKET', requestedQuantity: '0.01', stopPrice: '59000', triggered: false, limitPrice: '58410', lockedAmount: '0.01', lockedAsset: 'BTC', ocoGroupId: null } as unknown as DemoOrder;
    const text = buildAssistantContext('Какой риск у моего стоп-лосса?', {}, sources({ openOrders: () => [order] }));
    assert.match(text, /BTCUSDT продажа STOP_MARKET: количество 0\.01, стоп 59000 \(ещё не сработал\), лимит\/граница 58410/);
    assert.match(text, /Не советуй, что купить или продать/);
    assert.match(text, /Демо-счёт: свободно 9000/, 'risk needs the account too');
  });

  it('nothing personal leaks: no ids, e-mail or tokens in the new sections', () => {
    const text = buildAssistantContext('Статистика, риск и сводка по рынку', { symbol: 'BTCUSDT', interval: '1h' }, sources({ performance: () => perf, openOrders: () => [], intelligence: () => null }));
    assert.doesNotMatch(text, /@|demo_ord_|Bearer|token/i);
  });
});
