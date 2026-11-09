import type { CandleInterval, DemoOrder, MarketCandle } from '../contracts/api-types.ts';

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
}

export type ContextTopic = 'account' | 'history';

const ACCOUNT_RE = /портф|баланс|сч[её]т|позици|p&l|pnl|прибыл|убыт|актив|деньг|средств|у меня|мой|мои|моя|моё|моего|моих|portfolio|balance|account|position|profit|loss|my /i;
const HISTORY_RE = /истори|операци|сделк|заявк|ордер|купил|продал|исполн|отмен|order|trade|history|bought|sold|fill/i;

/** Which private parts of the account the question needs. Market data is always small and public. */
export function topicsOf(question: string): Set<ContextTopic> {
  const topics = new Set<ContextTopic>();
  if (ACCOUNT_RE.test(question)) topics.add('account');
  if (HISTORY_RE.test(question)) topics.add('history');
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
  return lines.join('\n');
}
