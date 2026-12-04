import { compare, DECIMAL_ZERO, parseDecimal } from '../features/converter/utils/decimal.ts';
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
  return { days: end - start + 1, recorded: selected.length, complete: selected.filter(row => row.unpriced === 0).length,
    items: selected.map(row => ({ ...row, date: new Date(row.day * DAY_MS).toISOString().split('T')[0]!,
      basisPoints: row.unpriced === 0 ? basisPoints(parseDecimal(row.subtotal)!, peak) : null })) };
}
