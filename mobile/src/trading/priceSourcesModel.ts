/**
 * Phase 12: «Источники цен» — pure presentation rules for the comparison of the execution feed with
 * the reference venues (GET /v1/market/liquidity). No React here: tested as plain functions.
 */
import type { LiquidityQuality, LiquiditySourceStatus, LiquiditySourceView, LiquidityView } from '../api/contracts';

export type Tone = 'positive' | 'warning' | 'negative' | 'neutral';

export const STATUS_LABEL: Record<LiquiditySourceStatus, string> = {
  live: 'На связи',
  stale: 'Устарело',
  down: 'Нет связи',
  connecting: 'Подключение',
  unsupported: 'Нет пары',
};

export const STATUS_TONE: Record<LiquiditySourceStatus, Tone> = { live: 'positive', stale: 'warning', down: 'negative', connecting: 'neutral', unsupported: 'neutral' };

/** «+0,01 %» / «−2,44 %»; a proper minus sign; «—» without data. */
export function deviationText(percent: string | null): string {
  if (percent === null) return '—';
  const value = Number(percent);
  if (!Number.isFinite(value)) return '—';
  const body = Math.abs(value).toFixed(2).replace('.', ',');
  return `${value > 0 ? '+' : value < 0 ? '−' : ''}${body} %`;
}

/** «120 мс» / «1,4 с». */
export function delayText(ms: number | null): string {
  if (ms === null) return '—';
  return ms < 1000 ? `${Math.round(ms)} мс` : `${(ms / 1000).toFixed(1).replace('.', ',')} с`;
}

/** The short line under the name: the venue's own pair name, or why there is no price. */
export function sourceNote(source: LiquiditySourceView): string {
  if (source.role === 'execution') return 'заявки исполняются здесь';
  if (source.status === 'unsupported') return `нет пары ${source.venueSymbol ?? ''}`.trim();
  if (source.status === 'down') return source.failures > 0 ? `не отвечает · попыток ${source.failures}` : 'не отвечает';
  if (source.status === 'connecting') return 'ждём ответ';
  return source.venueSymbol ?? '';
}

export interface QualitySummary {
  readonly tone: Tone;
  readonly title: string;
  readonly text: string;
}

/** The one-line verdict above the table. Never promises anything about the future. */
export function qualitySummary(view: LiquidityView): QualitySummary {
  const quality: LiquidityQuality = view.quality;
  const venues = view.consensus.sources;
  if (quality === 'ok') {
    return { tone: 'positive', title: 'Цена сходится с другими биржами', text: `Отклонение от медианы ${venues} бирж: ${deviationText(view.executionDeviationPercent)} при допуске ${deviationText(view.maxDeviationPercent).replace('+', '')}.` };
  }
  if (quality === 'deviation') {
    const action = view.guard === 'block' ? 'Новые заявки по паре приостановлены, пока цена не вернётся.' : 'Проверьте цену перед заявкой.';
    return { tone: 'negative', title: 'Цена расходится с другими биржами', text: `Отклонение ${deviationText(view.executionDeviationPercent)} — больше допуска ${deviationText(view.maxDeviationPercent).replace('+', '')}. ${action}` };
  }
  return { tone: 'neutral', title: 'Сравнить не с чем', text: venues === 0 ? 'Сейчас ни одна биржа для сравнения не на связи.' : 'Бирж на связи слишком мало или они расходятся между собой — сравнение не делается.' };
}

/** Screen-reader sentence of one row. */
export function sourceSpoken(source: LiquiditySourceView, quoteAsset: string): string {
  const price = source.bid !== null && source.ask !== null ? `покупка ${source.bid}, продажа ${source.ask} ${quoteAsset}` : 'цены нет';
  const deviation = source.role === 'reference' && source.deviationPercent !== null ? `, отличие от цены исполнения ${deviationText(source.deviationPercent)}` : '';
  return `${source.name}, ${source.role === 'execution' ? 'источник исполнения' : 'для сравнения'}: ${STATUS_LABEL[source.status]}, ${price}${deviation}`;
}
