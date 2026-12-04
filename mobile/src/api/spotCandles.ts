import { compare, parseDecimal } from '../features/converter/utils/decimal.ts';

export interface HourCandle {
  openTime: number;
  open: string;
  high: string;
  low: string;
  close: string;
  volume: string;
}

const hour = 3600000;
const lastDate = 8_640_000_000_000_000;
function price(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 100 && /^(0|[1-9]\d*)(\.\d+)?$/.test(value) && /[1-9]/.test(value);
}

export function parseSpotHours(raw: unknown, symbol: string) {
  if (!raw || typeof raw !== 'object' || !('symbol' in raw) || raw.symbol !== symbol ||
      !('interval' in raw) || raw.interval !== '1h' || !('from' in raw) || typeof raw.from !== 'number' ||
      !('until' in raw) || typeof raw.until !== 'number' || !Number.isSafeInteger(raw.from) ||
      raw.from < 0 || raw.from % hour !== 0 || raw.until !== raw.from + 24 * hour || raw.until > lastDate ||
      !('candles' in raw) || !Array.isArray(raw.candles) || raw.candles.length > 24) return null;
  const candles: HourCandle[] = [];
  let previous = raw.from - hour;
  for (const row of raw.candles) {
    if (!row || !Number.isSafeInteger(row.openTime) || row.openTime % hour !== 0 ||
        row.openTime <= previous || row.openTime >= raw.until || !price(row.open) || !price(row.high) ||
        !price(row.low) || !price(row.close) || !price(row.volume)) return null;
    const [open, high, low, close] = [row.open, row.high, row.low, row.close].map(parseDecimal);
    if (!open || !high || !low || !close || compare(low, open) > 0 || compare(low, close) > 0 ||
        compare(high, open) < 0 || compare(high, close) < 0) return null;
    previous = row.openTime;
    candles.push(row);
  }
  return { from: raw.from, candles };
}
