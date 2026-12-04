import { parseDecimal, toPlainString } from '../features/converter/utils/decimal.ts';
import { spotCandleStep } from './spotCandles.ts';
import type { SpotCandleWindow } from './spotCandles.ts';

function commonScale(values: readonly string[]): number {
  return Math.max(0, ...values.map(value => parseDecimal(value)!.scale));
}

function units(value: string, scale: number): bigint {
  const decimal = parseDecimal(value)!;
  return decimal.units * 10n ** BigInt(scale - decimal.scale);
}

function plain(value: bigint, scale: number): string {
  return toPlainString(parseDecimal(toPlainString({ units: value, scale }))!);
}

function roundRatio(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator / 2n) / denominator;
}

function changePercent(open: bigint, close: bigint): string {
  const delta = close - open;
  const magnitude = delta < 0n ? -delta : delta;
  const rounded = roundRatio(magnitude * 10_000n, open);
  return (rounded === 0n ? '' : delta < 0n ? '-' : '+') + toPlainString({ units: rounded, scale: 2 });
}

export interface SpotIndicatorPoint {
  openTime: number;
  sma7: string | null;
  sma14: string | null;
  rsi14: string | null;
  volumePercent: number;
}

/** Analytics are derived only from validated committed candles. Empty buckets are never fabricated.
 * SMA uses contiguous closes, rounded to at least eight decimal places.
 * RSI uses Wilder's recurrence with exact common-denominator gain/loss integers, rounded only for display.
 * Any missing bucket resets both warm-up windows. The current bucket may still change. */
export function spotMarketAnalytics(data: SpotCandleWindow) {
  const candles = data.candles;
  if (!candles.length) return null;
  const priceScale = commonScale(candles.flatMap(c => [c.open, c.high, c.low, c.close]));
  const volumeScale = commonScale(candles.map(c => c.volume));
  const closes = candles.map(c => units(c.close, priceScale));
  const volumes = candles.map(c => units(c.volume, volumeScale));
  const maxVolume = volumes.reduce((a, b) => a > b ? a : b, 0n);
  const first = candles[0]!;
  const last = candles.at(-1)!;
  const high = candles.reduce((max, c) => {
    const next = units(c.high, priceScale);
    return next > max ? next : max;
  }, units(first.high, priceScale));
  const low = candles.reduce((min, c) => {
    const next = units(c.low, priceScale);
    return next < min ? next : min;
  }, units(first.low, priceScale));
  const displayScale = Math.max(8, priceScale);
  const displayFactor = 10n ** BigInt(displayScale - priceScale);
  let consecutive: bigint[] = [];
  let gain = 0n, loss = 0n, denominator = 1n;
  let previous: number | undefined;
  const points: SpotIndicatorPoint[] = candles.map((candle, i) => {
    if (previous === undefined || candle.openTime - previous !== spotCandleStep[data.interval]) {
      consecutive = [];
      gain = loss = 0n;
      denominator = 1n;
    }
    previous = candle.openTime;
    const close = closes[i]!;
    const preceding = consecutive.at(-1);
    consecutive.push(close);
    let rsi: string | null = null;
    if (preceding !== undefined) {
      const delta = close - preceding;
      const up = delta > 0n ? delta : 0n;
      const down = delta < 0n ? -delta : 0n;
      if (consecutive.length <= 15) {
        gain += up; loss += down;
        if (consecutive.length === 15) denominator = 14n;
      } else {
        gain = gain * 13n + up * denominator;
        loss = loss * 13n + down * denominator;
        denominator *= 14n;
      }
      if (consecutive.length >= 15) {
        const total = gain + loss;
        const rounded = total === 0n ? 5000n : roundRatio(gain * 10_000n, total);
        rsi = toPlainString({ units: rounded, scale: 2 });
      }
    }
    const average = (period: number) => consecutive.length < period ? null
      : plain(roundRatio(consecutive.slice(-period).reduce((sum, n) => sum + n, 0n) * displayFactor, BigInt(period)), displayScale);
    return { openTime: candle.openTime, sma7: average(7), sma14: average(14), rsi14: rsi,
      volumePercent: maxVolume === 0n ? 0 : Number(volumes[i]! * 10_000n / maxVolume) / 100 };
  });
  return {
    open: first.open, last: last.close, high: plain(high, priceScale), low: plain(low, priceScale),
    volume: plain(volumes.reduce((a, b) => a + b, 0n), volumeScale),
    changePercent: changePercent(units(first.open, priceScale), units(last.close, priceScale)),
    populatedBuckets: candles.length, points,
  };
}
