import { SPOT_CANDLE_LIMIT, spotCandleStep } from '../api/spotCandles';
import type { SpotCandleWindow } from '../api/spotCandles';
import { toPlainString } from '../features/converter/utils/decimal';

/** Values are the non-empty set of validated candle and visible indicator prices. */
export function spotChartPriceAxis(values: readonly string[], height: number) {
  const scale = Math.max(...values.map(value => value.split('.')[1]?.length ?? 0));
  function units(value: string) {
    const [whole, fraction = ''] = value.split('.');
    return BigInt(whole + fraction.padEnd(scale, '0'));
  }
  const prices = values.map(units);
  const bottom = prices.reduce((a, b) => a < b ? a : b);
  const top = prices.reduce((a, b) => a > b ? a : b);
  const range = top - bottom;
  const label = (value: bigint) => toPlainString({ units: value, scale });
  const y = (value: string) => range === 0n ? height / 2 : Number((top - units(value)) * BigInt(height) / range);
  if (range === 0n) return { units, y, ticks: [{ position: height / 2, label: label(top) }] };

  const sum = top + bottom;
  const midpoint = sum % 2n === 0n ? label(sum / 2n) : toPlainString({ units: sum * 5n, scale: scale + 1 });
  return {
    units,
    y,
    ticks: [
      { position: 0, label: label(top) },
      { position: height / 2, label: midpoint },
      { position: height, label: label(bottom) },
    ],
  };
}

/** Keep labels on actual slot boundaries even when the response begins near the Unix epoch. */
export function spotChartTimeAxis(data: SpotCandleWindow) {
  const step = spotCandleStep[data.interval];
  const start = data.until - SPOT_CANDLE_LIMIT * step;
  const middle = data.until - (SPOT_CANDLE_LIMIT / 2) * step;
  return {
    start: start < data.from ? null : start,
    middle: middle < data.from ? null : middle,
    end: data.until,
  };
}
