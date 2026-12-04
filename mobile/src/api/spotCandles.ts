import { compare, parseDecimal } from '../features/converter/utils/decimal.ts';

export interface SpotCandle {
  openTime: number;
  open: string;
  high: string;
  low: string;
  close: string;
  volume: string;
}

export const SPOT_CANDLE_INTERVALS = ['1m', '5m', '15m', '1h', '4h', '1d', '1w'] as const;
export type SpotCandleInterval = typeof SPOT_CANDLE_INTERVALS[number];
export const SPOT_CANDLE_LIMIT = 24;
export const spotCandleStep: Record<SpotCandleInterval, number> = {
  '1m': 60_000, '5m': 300_000, '15m': 900_000, '1h': 3_600_000, '4h': 14_400_000, '1d': 86_400_000, '1w': 604_800_000,
};
export interface SpotCandleWindow {
  from: number;
  until: number;
  interval: SpotCandleInterval;
  candles: SpotCandle[];
}
const lastDate = 8_640_000_000_000_000;
function price(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 100 && /^(0|[1-9]\d*)(\.\d+)?$/.test(value) && /[1-9]/.test(value);
}

export function parseSpotCandles(raw: unknown, symbol: string, interval: SpotCandleInterval): SpotCandleWindow | null {
  const step = spotCandleStep[interval];
  const offset = interval === '1w' ? 4 * spotCandleStep['1d'] : 0;
  if (!step || !raw || typeof raw !== 'object' || !('symbol' in raw) || raw.symbol !== symbol ||
      !('interval' in raw) || raw.interval !== interval || !('from' in raw) || typeof raw.from !== 'number' ||
      !('until' in raw) || typeof raw.until !== 'number' || !Number.isSafeInteger(raw.from) || !Number.isSafeInteger(raw.until) ||
      raw.from < 0 || raw.until <= raw.from || (raw.until - offset) % step !== 0 ||
      raw.from !== Math.max(0, raw.until - SPOT_CANDLE_LIMIT * step) || raw.until > lastDate ||
      !('candles' in raw) || !Array.isArray(raw.candles) || raw.candles.length > SPOT_CANDLE_LIMIT) return null;
  const candles: SpotCandle[] = [];
  let previous = -1;
  for (const row of raw.candles) {
    if (!row || !Number.isSafeInteger(row.openTime) || (row.openTime - offset) % step !== 0 ||
        row.openTime < raw.from || row.openTime <= previous || row.openTime >= raw.until || !price(row.open) || !price(row.high) ||
        !price(row.low) || !price(row.close) || !price(row.volume)) return null;
    const [open, high, low, close] = [row.open, row.high, row.low, row.close].map(parseDecimal);
    if (!open || !high || !low || !close || compare(low, open) > 0 || compare(low, close) > 0 ||
        compare(high, open) < 0 || compare(high, close) < 0) return null;
    previous = row.openTime;
    candles.push({ openTime: row.openTime, open: row.open, high: row.high, low: row.low, close: row.close, volume: row.volume });
  }
  return { from: raw.from, until: raw.until, interval, candles };
}

export function parseSpotHours(raw: unknown, symbol: string) {
  const data = parseSpotCandles(raw, symbol, '1h');
  return data && { from: data.from, candles: data.candles };
}

/** Preserve missing intervals, including Monday-aligned weekly candles. */
export function spotCandleSlot(data: SpotCandleWindow, openTime: number) {
  return (openTime - (data.until - SPOT_CANDLE_LIMIT * spotCandleStep[data.interval])) / spotCandleStep[data.interval];
}
