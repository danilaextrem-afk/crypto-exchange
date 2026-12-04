import { compare, DECIMAL_ZERO, parseDecimal, toPlainString } from '../features/converter/utils/decimal.ts';
import type { Decimal } from '../features/converter/utils/decimal.ts';

export const PORTFOLIO_HISTORY_WINDOWS = [7, 30, 90] as const;
export type PortfolioHistoryWindow = typeof PORTFOLIO_HISTORY_WINDOWS[number];
const DAY_MS = 86_400_000;
export interface PortfolioHistoryPoint { day: number; capturedAt: number; subtotal: string; unpriced: number }
export interface IndependentSpotPortfolioHistoryData { quoteAsset: string; serverTime: number; items: PortfolioHistoryPoint[]; autoCapture?: boolean }
function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

export function parseSpotPortfolioHistory(value: unknown): IndependentSpotPortfolioHistoryData | null {
  const body = object(value);
  if (!body || typeof body.quoteAsset !== 'string' || !/^[A-Z0-9]{2,24}$/.test(body.quoteAsset) ||
      (body.autoCapture !== undefined && typeof body.autoCapture !== 'boolean') ||
      !integer(body.serverTime, 0, 8.64e15) || !Array.isArray(body.items) || body.items.length > 90) return null;
  const today = Math.floor(body.serverTime / DAY_MS);
  let previous = Math.max(-1, today - 90);
  const items: PortfolioHistoryPoint[] = [];
  for (const entry of body.items) {
    const row = object(entry);
    if (!row || !integer(row.day, previous + 1, today) ||
        !integer(row.capturedAt, row.day * DAY_MS, Math.min(body.serverTime, (row.day + 1) * DAY_MS - 1)) ||
        !integer(row.unpriced, 0, 8) || typeof row.subtotal !== 'string' || row.subtotal.length > 200 ||
        !/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(row.subtotal)) return null;
    previous = row.day;
    items.push({ day: row.day, capturedAt: row.capturedAt, subtotal: row.subtotal, unpriced: row.unpriced });
  }
  return { quoteAsset: body.quoteAsset, serverTime: body.serverTime, items, ...(typeof body.autoCapture === 'boolean' ? { autoCapture: body.autoCapture } : {}) };
}

function basisPoints(value: Decimal, peak: Decimal): number {
  if (peak.units === 0n) return 0;
  const scale = Math.max(value.scale, peak.scale);
  return Number(value.units * 10n ** BigInt(scale - value.scale) * 10_000n / (peak.units * 10n ** BigInt(scale - peak.scale)));
}

export interface PortfolioValueChange {
  from: number;
  to: number;
  direction: 'up' | 'down' | 'flat';
  absolute: string;
  percent: string | null;
  belowDisplayPercent: boolean;
}

/** Exact signed difference, with half-up percentage rounding and no zero-baseline ratio. */
function valueChange(from: PortfolioHistoryPoint, to: PortfolioHistoryPoint): PortfolioValueChange {
  const base = parseDecimal(from.subtotal)!;
  const current = parseDecimal(to.subtotal)!;
  const scale = Math.max(base.scale, current.scale);
  const baseline = base.units * 10n ** BigInt(scale - base.scale);
  const delta = current.units * 10n ** BigInt(scale - current.scale) - baseline;
  const direction = delta > 0n ? 'up' : delta < 0n ? 'down' : 'flat';
  const sign = direction === 'up' ? '+' : direction === 'down' ? '-' : '';
  const magnitude = delta < 0n ? -delta : delta;
  const absolute = sign + toPlainString(parseDecimal(toPlainString({ units: magnitude, scale }))!);
  let percent: string | null = null;
  let belowDisplayPercent = false;
  if (baseline !== 0n) {
    const numerator = magnitude * 10_000n;
    const rounded = numerator / baseline + (numerator % baseline * 2n >= baseline ? 1n : 0n);
    belowDisplayPercent = magnitude !== 0n && rounded === 0n;
    percent = (rounded === 0n ? '' : sign) + toPlainString({ units: rounded, scale: 2 });
  }
  return { from: from.capturedAt, to: to.capturedAt, direction, absolute, percent, belowDisplayPercent };
}

/** Chart only observed complete snapshots; partial points stay visibly separate, no interpolation. */
export function spotPortfolioHistoryChart(history: IndependentSpotPortfolioHistoryData, window: PortfolioHistoryWindow) {
  const end = Math.floor(history.serverTime / DAY_MS);
  const start = Math.max(0, end - window + 1);
  const selected = history.items.filter(row => row.day >= start && row.day <= end);
  let peak = DECIMAL_ZERO;
  for (const row of selected) {
    if (row.unpriced !== 0) continue;
    const value = parseDecimal(row.subtotal)!;
    if (compare(value, peak) > 0) peak = value;
  }
  const complete = selected.filter(row => row.unpriced === 0);
  let previous: PortfolioHistoryPoint | undefined;
  const items = selected.map(row => {
    const changeFromPrevious = row.unpriced === 0 && previous ? valueChange(previous, row) : null;
    if (row.unpriced === 0) previous = row;
    return { ...row, date: new Date(row.day * DAY_MS).toISOString().split('T')[0]!,
      basisPoints: row.unpriced === 0 ? basisPoints(parseDecimal(row.subtotal)!, peak) : null, changeFromPrevious };
  });
  return { startDay: start, days: end - start + 1, peak: complete.length ? toPlainString(peak) : null, recorded: selected.length, complete: complete.length, items,
    change: complete.length >= 2 ? valueChange(complete[0]!, complete[complete.length - 1]!) : null };
}

export type PortfolioHistoryChart = ReturnType<typeof spotPortfolioHistoryChart>;
type SavedPortfolioChartPoint = PortfolioHistoryChart['items'][number];
export type PortfolioTimelineSlot = { day: number; date: string } & (
  { kind: 'missing'; point: null } |
  { kind: 'partial' | 'zero' | 'tiny' | 'value'; point: SavedPortfolioChartPoint }
);

/** Calendar slots are positions, never fabricated valuation observations. */
export function portfolioTimeline(chart: PortfolioHistoryChart): PortfolioTimelineSlot[] {
  const points = new Map(chart.items.map(point => [point.day, point]));
  return Array.from({ length: chart.days }, (_, index) => {
    const day = chart.startDay + index;
    const date = new Date(day * DAY_MS).toISOString().split('T')[0]!;
    const point = points.get(day);
    if (!point) return { day, date, kind: 'missing', point: null };
    const kind = point.basisPoints === null ? 'partial' : parseDecimal(point.subtotal)!.units === 0n ? 'zero'
      : point.basisPoints < 100 ? 'tiny' : 'value';
    return { day, date, kind, point };
  });
}

/** Keep a selected in-window day, otherwise default to the latest saved point. */
export function portfolioTimelineSelection(slots: readonly PortfolioTimelineSlot[], day: number | null) {
  const selected = slots.find(slot => slot.day === day);
  if (selected) return selected;
  for (let index = slots.length - 1; index >= 0; index--) {
    if (slots[index]!.point !== null) return slots[index]!;
  }
  return slots[slots.length - 1] ?? null;
}

/** Observed valuation statistics, not investment returns: ignores partial and absent samples. */
export function portfolioObservationStats(chart: PortfolioHistoryChart) {
  const points = chart.items.filter(point => point.unpriced === 0);
  const values = points.map(point => parseDecimal(point.subtotal)!);
  const scale = values.reduce((max, value) => Math.max(max, value.scale), 0);
  const units = values.map(value => value.units * 10n ** BigInt(scale - value.scale));
  let highIndex = 0;
  let lowIndex = 0;
  let runningPeakIndex = 0;
  let drawdownFrom = -1;
  let drawdownTo = -1;
  let bestDrop = 0n;
  let bestPeak = 1n;
  let comparable = false;
  for (let index = 1; index < points.length; index++) {
    const current = units[index]!;
    const runningPeak = units[runningPeakIndex]!;
    if (current > units[highIndex]!) highIndex = index;
    if (current < units[lowIndex]!) lowIndex = index;
    if (runningPeak > 0n) {
      comparable = true;
      const drop = runningPeak - current;
      // Compare exact fractions, not their rounded display percentages.
      if (drop > 0n && drop * bestPeak > bestDrop * runningPeak) {
        drawdownFrom = runningPeakIndex;
        drawdownTo = index;
        bestDrop = drop;
        bestPeak = runningPeak;
      }
    }
    if (current > runningPeak) runningPeakIndex = index;
  }
  return {
    high: points[highIndex] ?? null,
    low: points[lowIndex] ?? null,
    complete: points.length,
    partial: chart.recorded - points.length,
    missing: chart.days - chart.recorded,
    drawdownComparable: comparable,
    maxDrawdown: drawdownFrom >= 0 ? valueChange(points[drawdownFrom]!, points[drawdownTo]!) : null,
  };
}
