import type { CandleInterval, DemoOrder, MarketCandle, PairIntelligence, TradingPerformance } from '../contracts/api-types.ts';

/**
 * Reference data for AI Assistant (Phase 9). Only what the question needs is attached:
 *  - market data of the pair the user is looking at (or of every pair when none is chosen), each
 *    number marked LIVE / STALE (with its age) / NO DATA — the model is told never to fill gaps;
 *  - the chart interval the user is looking at: a summary of the candles the server already holds;
 *  - the demo account (balance, positions, result) only when the question is about the account;
 *  - recent demo operations only when the question is about history or orders.
 * No e-mail, name, ids, tokens or keys: numbers only.
 */

export interface AssistantRequestContext {
  /** The trading pair open in the app (e.g. BTCUSDT); unknown values are dropped by the caller. */
  readonly symbol?: string | undefined;
  /** The chart interval open in the app. */
  readonly interval?: CandleInterval | undefined;
}

export interface QuoteSnapshot {
  readonly symbol: string;
  readonly ask: string | null;
  readonly bid: string | null;
  /** null = the stream has no usable quote now. */
  readonly ageMs: number | null;
}

export interface DaySnapshot {
  readonly lastPrice: string;
  readonly changePercent24h: string;
  readonly high24h: string;
  readonly low24h: string;
  readonly volume24h: string;
  readonly ageMs: number;
}

export interface CandleSnapshot {
  readonly candles: readonly MarketCandle[];
  readonly ageMs: number;
}

export interface AccountSnapshot {
  readonly quoteAsset: string;
  readonly cash: string;
  readonly cashLocked: string;
  readonly initialBalance: string;
  readonly positions: readonly { asset: string; quantity: string; averageCost: string | null; markPrice: string | null; unrealizedPnl: string | null }[];
  readonly equity: string | null;
  readonly totalPnl: string | null;
}

export interface ContextSources {
  readonly now: number;
  readonly pairs: readonly string[];
  readonly staleAfterMs: number;
  quote(symbol: string): QuoteSnapshot;
  day(symbol: string): DaySnapshot | null;
  candles(symbol: string, interval: CandleInterval): CandleSnapshot | null;
  account(): AccountSnapshot;
  orders(limit: number): readonly DemoOrder[];
  /** Phase 11: the user's trading results (from the server ledger). */
  performance?(): TradingPerformance;
  /** Phase 11: open orders (limit, conditional, OCO legs). */
  openOrders?(): readonly DemoOrder[];
  /** Phase 11: market figures of a pair from data the server already holds (no request). */
  intelligence?(symbol: string): PairIntelligence | null;
}

export type ContextTopic = 'account' | 'history' | 'performance' | 'indicators' | 'market' | 'risk';

const ACCOUNT_RE = /портф|баланс|сч[её]т|позици|p&l|pnl|прибыл|убыт|актив|деньг|средств|у меня|мой|мои|моя|моё|моего|моих|portfolio|balance|account|position|profit|loss|my /i;
const HISTORY_RE = /истори|операци|сделк|заявк|ордер|купил|продал|исполн|отмен|order|trade|history|bought|sold|fill/i;
// Phase 11 topics.
const PERFORMANCE_RE = /статистик|результат|win ?rate|винрейт|прибыльн|убыточн|эффективн|мои ошибк|как я торгую|profit factor|performance|statistics/i;
const INDICATOR_RE = /индикатор|rsi|\bma\b|ema|sma|скользящ|средн[а-я]* лини|болинджер|боллинджер|bollinger|волатильн|volatil|перекуплен|перепродан|overbought|oversold/i;
const MARKET_RE = /рын[оку]|сводк|обзор|что происходит|аномал|резк|необычн|всплеск|объём|объем|лидер|market|summary|anomal|spike/i;
const RISK_RE = /риск|стоп|stop|тейк|take ?profit|oco|потеря|потерять|просадк|сколько могу|размер позиц|risk|drawdown/i;

/** Which private parts of the account the question needs. Market data is always small and public. */
export function topicsOf(question: string): Set<ContextTopic> {
  const topics = new Set<ContextTopic>();
  if (ACCOUNT_RE.test(question)) topics.add('account');
  if (HISTORY_RE.test(question)) topics.add('history');
  if (PERFORMANCE_RE.test(question)) topics.add('performance');
  if (INDICATOR_RE.test(question)) topics.add('indicators');
  if (MARKET_RE.test(question)) topics.add('market');
  if (RISK_RE.test(question)) {
    topics.add('risk');
    topics.add('account');
  }
  return topics;
}

const INTERVAL_TEXT: Record<CandleInterval, string> = { '1m': '1 минута', '5m': '5 минут', '15m': '15 минут', '1h': '1 час', '4h': '4 часа', '1d': '1 день', '1w': '1 неделя' };

function age(ms: number): string {
  if (ms < 60_000) return `${Math.max(0, Math.round(ms / 1000))} с`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} мин`;
  return `${Math.round(ms / 3_600_000)} ч`;
}

function pct(from: number, to: number): string {
  if (!Number.isFinite(from) || !Number.isFinite(to) || from === 0) return 'нет данных';
  const v = ((to - from) / from) * 100;
  return `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`;
}

/** RSI (Wilder, period 14) of closes; null with too few candles. */
export function rsi(closes: readonly number[], period = 14): number | null {
  if (closes.length < period + 1) return null;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = (closes[i] as number) - (closes[i - 1] as number);
    if (d >= 0) gain += d;
    else loss -= d;
  }
  gain /= period;
  loss /= period;
  for (let i = period + 1; i < closes.length; i++) {
    const d = (closes[i] as number) - (closes[i - 1] as number);
    gain = (gain * (period - 1) + Math.max(d, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-d, 0)) / period;
  }
  if (loss === 0) return gain === 0 ? 50 : 100;
  return 100 - 100 / (1 + gain / loss);
}

export function sma(closes: readonly number[], period: number): number | null {
  if (closes.length < period) return null;
  return closes.slice(-period).reduce((a, b) => a + b, 0) / period;
}

export function ema(closes: readonly number[], period: number): number | null {
  if (closes.length < period) return null;
  const k = 2 / (period + 1);
  let value = (sma(closes.slice(0, period), period) as number);
  for (let i = period; i < closes.length; i++) value = (closes[i] as number) * k + value * (1 - k);
  return value;
}

/** Bollinger bands (20, 2σ): [lower, middle, upper]. */
export function bollinger(closes: readonly number[], period = 20, width = 2): [number, number, number] | null {
  const mid = sma(closes, period);
  if (mid === null) return null;
  const window = closes.slice(-period);
  const sd = Math.sqrt(window.reduce((a, b) => a + (b - mid) ** 2, 0) / period);
  return [mid - width * sd, mid, mid + width * sd];
}

const fx = (v: number | null, d = 2): string => (v === null || !Number.isFinite(v) ? 'НЕТ ДАННЫХ' : v.toFixed(d));

/** Indicators of the candles on the user's chart — computed here, so the model never guesses them. */
export function indicatorSummary(symbol: string, interval: CandleInterval, snap: CandleSnapshot): string {
  const closes = snap.candles.map((c) => Number(c.close)).filter((v) => Number.isFinite(v));
  const r = rsi(closes);
  const bands = bollinger(closes);
  const zone = r === null ? '' : r >= 70 ? ' (зона «перекупленности» по классическому порогу 70)' : r <= 30 ? ' (зона «перепроданности» по классическому порогу 30)' : ' (между порогами 30 и 70)';
  return [
    `Индикаторы ${symbol}, свечи ${INTERVAL_TEXT[interval]} (посчитаны сервером VeltriX по ${closes.length} закрытиям; это описание прошлого, не прогноз):`,
    `RSI 14: ${fx(r, 1)}${zone}; MA 7: ${fx(sma(closes, 7))}; MA 25: ${fx(sma(closes, 25))}; EMA 20: ${fx(ema(closes, 20))}; Боллинджер 20/2σ: нижняя ${fx(bands?.[0] ?? null)}, средняя ${fx(bands?.[1] ?? null)}, верхняя ${fx(bands?.[2] ?? null)}; последнее закрытие ${fx(closes.at(-1) ?? null)}.`,
  ].join('\n');
}

function intelligenceLine(p: PairIntelligence): string {
  const anomalies = p.anomalies.length === 0 ? 'аномалий нет' : `аномалии: ${p.anomalies.map((a) => a.text).join(' ')}`;
  return `${p.symbol} (Bybit, свечи 1 ч: ${p.candles}${p.stale ? ', УСТАРЕЛО' : ''}): 24 ч ${p.changePercent24h ?? 'НЕТ ДАННЫХ'}%, за час ${p.move1hPercent ?? 'НЕТ ДАННЫХ'}%, волатильность за сутки ${p.volatility24hPercent ?? 'НЕТ ДАННЫХ'}% (за 7 дн ${p.volatility7dPercent ?? 'НЕТ ДАННЫХ'}%), положение в диапазоне 24 ч ${p.rangePosition24hPercent ?? 'НЕТ ДАННЫХ'}%, объём часа к медиане ${p.volumeRatio ?? 'НЕТ ДАННЫХ'}; ${anomalies}`;
}

/** Summary of the candles of one interval: range of the window, change, extremes, last candle. */
export function candleSummary(symbol: string, interval: CandleInterval, snap: CandleSnapshot, staleAfterMs: number): string {
  const c = snap.candles;
  const first = c[0];
  const last = c[c.length - 1];
  if (first === undefined || last === undefined) return `График ${symbol}, ${INTERVAL_TEXT[interval]}: НЕТ ДАННЫХ.`;
  const highs = c.map((x) => Number(x.high));
  const lows = c.map((x) => Number(x.low));
  const state = snap.ageMs > Math.max(staleAfterMs, 120_000) ? `УСТАРЕЛО, получено ${age(snap.ageMs)} назад` : `LIVE, получено ${age(snap.ageMs)} назад`;
  const prev = c[c.length - 2];
  return [
    `График ${symbol}, свечи ${INTERVAL_TEXT[interval]} (Bybit, без спреда; ${state}): ${c.length} свечей с ${new Date(first.openTime).toISOString()} по ${new Date(last.openTime).toISOString()}.`,
    `За это окно: открытие ${first.open}, последнее закрытие ${last.close}, изменение ${pct(Number(first.open), Number(last.close))}, максимум ${Math.max(...highs)}, минимум ${Math.min(...lows)}.`,
    `Последняя свеча: открытие ${last.open}, максимум ${last.high}, минимум ${last.low}, закрытие ${last.close}, объём ${last.volume}${prev !== undefined ? `; к закрытию предыдущей ${pct(Number(prev.close), Number(last.close))}` : ''}.`,
  ].join('\n');
}

/** The reference text for one question. */
export function buildAssistantContext(question: string, request: AssistantRequestContext, src: ContextSources): string {
  const topics = topicsOf(question);
  const symbol = request.symbol !== undefined && src.pairs.includes(request.symbol) ? request.symbol : undefined;
  const lines: string[] = [
    `Время сервера: ${new Date(src.now).toISOString()}.`,
    'Обозначения: LIVE — данные свежие; УСТАРЕЛО — последняя полученная копия, так и скажи пользователю; НЕТ ДАННЫХ — числа нет, не подставляй своё.',
  ];
  if (symbol !== undefined) lines.push(`Пользователь сейчас смотрит пару ${symbol}${request.interval !== undefined ? `, график ${INTERVAL_TEXT[request.interval]}` : ''}.`);

  for (const pair of symbol !== undefined ? [symbol] : src.pairs) {
    const q = src.quote(pair);
    if (q.ask === null || q.bid === null || q.ageMs === null) lines.push(`Котировка VeltriX ${pair}: НЕТ ДАННЫХ (поток котировок не даёт актуальную цену).`);
    else lines.push(`Котировка VeltriX ${pair} (Bybit + спред VeltriX; ${q.ageMs > src.staleAfterMs ? `УСТАРЕЛО, ${age(q.ageMs)}` : 'LIVE'}): покупка ${q.ask}, продажа ${q.bid}.`);
    const d = src.day(pair);
    lines.push(
      d === null
        ? `Статистика 24 ч ${pair}: НЕТ ДАННЫХ.`
        : `Статистика 24 ч ${pair} (Bybit, без спреда; ${d.ageMs > 120_000 ? `УСТАРЕЛО, получено ${age(d.ageMs)} назад` : `LIVE, получено ${age(d.ageMs)} назад`}): последняя цена ${d.lastPrice}, изменение ${d.changePercent24h}%, максимум ${d.high24h}, минимум ${d.low24h}, объём ${d.volume24h}.`,
    );
  }
  if (symbol !== undefined && request.interval !== undefined) {
    const snap = src.candles(symbol, request.interval);
    lines.push(snap === null ? `График ${symbol}, ${INTERVAL_TEXT[request.interval]}: НЕТ ДАННЫХ (свечи не загружены).` : candleSummary(symbol, request.interval, snap, src.staleAfterMs));
  }

  if (topics.has('account')) {
    const a = src.account();
    lines.push(`Демо-счёт: свободно ${a.cash} ${a.quoteAsset} (из них в резерве лимитных заявок ${a.cashLocked}), начальный баланс ${a.initialBalance}.`);
    const open = a.positions.filter((p) => p.quantity !== '0');
    if (open.length === 0) lines.push('Открытых позиций нет.');
    for (const p of open) {
      lines.push(`Позиция ${p.asset}: ${p.quantity}, средняя цена ${p.averageCost ?? 'НЕТ ДАННЫХ'}, цена продажи VeltriX ${p.markPrice ?? 'НЕТ ДАННЫХ'}, нереализованный результат ${p.unrealizedPnl ?? 'НЕТ ДАННЫХ'}.`);
    }
    lines.push(`Итог демо-счёта: стоимость ${a.equity ?? 'НЕТ ДАННЫХ'}, результат с начала ${a.totalPnl ?? 'НЕТ ДАННЫХ'} ${a.quoteAsset}.`);
  } else {
    lines.push('Данные демо-счёта к этому вопросу не приложены (вопрос не о счёте). Если понадобятся цифры счёта — не придумывай их, предложи спросить о портфеле.');
  }

  if (topics.has('history')) {
    const orders = src.orders(10);
    if (orders.length === 0) lines.push('История демо-операций: заявок пока нет.');
    else {
      lines.push(`Последние демо-заявки (новые сверху, всего показано ${orders.length}):`);
      for (const o of orders) {
        lines.push(
          `- ${new Date(o.createdAt).toISOString()} ${o.symbol} ${o.side === 'BUY' ? 'покупка' : 'продажа'} ${o.type === 'LIMIT' ? `лимит ${o.limitPrice ?? ''}` : 'по рынку'}: статус ${o.status}, исполнено ${o.filledQuantity} из ${o.requestedQuantity}, средняя цена ${o.averagePrice ?? 'нет'}, комиссия ${o.fee} ${o.quoteAsset}${o.rejectReason ? `, причина отказа ${o.rejectReason}` : ''}.`,
        );
      }
    }
  }
  // Phase 11: trading results, indicators, market overview, risk of open orders.
  if (topics.has('performance') && src.performance !== undefined) {
    const p = src.performance();
    const t = p.totals;
    lines.push(
      `Результаты торговли пользователя (DEMO, из журнала сервера): заявок с исполнением ${t.orders}, покупок ${t.buys}, продаж ${t.sells}; закрытых продаж с прибылью ${t.wins}, с убытком ${t.losses}, доля прибыльных ${t.winRatePercent ?? 'НЕТ ДАННЫХ'}%; реализованный результат ${t.realizedPnl}, нереализованный ${t.unrealizedPnl ?? 'НЕТ ДАННЫХ'}, комиссии ${t.fees}; средний выигрыш ${t.averageWin ?? 'НЕТ ДАННЫХ'}, средний проигрыш ${t.averageLoss ?? 'НЕТ ДАННЫХ'}, profit factor ${t.profitFactor ?? 'НЕТ ДАННЫХ'}; лучшая продажа ${t.bestTrade ?? 'НЕТ ДАННЫХ'}, худшая ${t.worstTrade ?? 'НЕТ ДАННЫХ'}.`,
    );
    for (const pair of p.pairs.slice(0, 5)) lines.push(`- ${pair.symbol}: продаж ${pair.sells}, прибыльных ${pair.wins}, убыточных ${pair.losses}, результат ${pair.realizedPnl}, комиссии ${pair.fees}, объём ${pair.volume}.`);
    if (t.orders === 0) lines.push('Сделок ещё не было: статистики нет, не придумывай её.');
  }
  if (topics.has('indicators')) {
    if (symbol !== undefined && request.interval !== undefined) {
      const snap = src.candles(symbol, request.interval);
      lines.push(snap === null ? `Индикаторы ${symbol}: НЕТ ДАННЫХ (свечи не загружены).` : indicatorSummary(symbol, request.interval, snap));
    } else {
      lines.push('Индикаторы: пользователь не открыл график пары — значений нет. Объясни индикатор в общем виде или предложи открыть график.');
    }
  }
  if (topics.has('market') && src.intelligence !== undefined) {
    lines.push('Рыночные показатели пар VeltriX (биржевые цены Bybit без спреда; наблюдения о прошлом, не прогноз):');
    for (const pair of src.pairs) {
      const p = src.intelligence(pair);
      lines.push(p === null ? `- ${pair}: НЕТ ДАННЫХ.` : `- ${intelligenceLine(p)}`);
    }
  }
  if (topics.has('risk') && src.openOrders !== undefined) {
    const open = src.openOrders();
    if (open.length === 0) lines.push('Открытых заявок (лимитных, стоп, тейк-профит, OCO) нет.');
    else {
      lines.push(`Открытые демо-заявки (${open.length}):`);
      for (const o of open.slice(0, 15)) {
        lines.push(`- ${o.symbol} ${o.side === 'BUY' ? 'покупка' : 'продажа'} ${o.type}${o.ocoGroupId ? ' (нога OCO)' : ''}: количество ${o.requestedQuantity}, ${o.stopPrice ? `стоп ${o.stopPrice}${o.triggered === false ? ' (ещё не сработал)' : ' (сработал)'}, ` : ''}лимит/граница ${o.limitPrice ?? 'нет'}, в резерве ${o.lockedAmount} ${o.lockedAsset}.`);
      }
    }
    lines.push('О рисках: объясняй, что может произойти (проскальзывание, гэп за границу стопа, частичное исполнение, комиссия), и как это считается в VeltriX. Не советуй, что купить или продать, и не обещай результат.');
  }
  return lines.join('\n');
}
