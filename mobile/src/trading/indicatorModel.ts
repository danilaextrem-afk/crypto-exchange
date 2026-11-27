import type { MarketCandle } from '../api/contracts';
import type { CandleLayout } from './candleModel';

/**
 * Pure indicator maths of the terminal chart: MACD, Stochastic, VWAP. Every series is aligned with
 * `candles` and holds `null` wherever there is not enough history, so nothing is ever drawn from
 * a partial window. No React Native imports.
 */
export type Series = (number | null)[];
export interface Segment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

const finite = (v: number): number | null => (Number.isFinite(v) ? v : null);
const empty = (n: number): Series => new Array<number | null>(n).fill(null);

/** EMA over the defined part of `values` (nulls are skipped from the front only), seeded with the SMA of the first `period`. */
function emaOf(values: Series, period: number): Series {
  const out = empty(values.length);
  const first = values.findIndex((v) => v !== null);
  if (period < 1 || first < 0 || values.length - first < period) return out;
  let sum = 0;
  for (let i = first; i < first + period; i += 1) sum += values[i] as number;
  let ema = sum / period;
  out[first + period - 1] = finite(ema);
  const k = 2 / (period + 1);
  for (let i = first + period; i < values.length; i += 1) {
    ema = (values[i] as number) * k + ema * (1 - k);
    out[i] = finite(ema);
  }
  return out;
}

/** Simple average of the last `period` defined values; null until a full window exists. */
function smaOf(values: Series, period: number): Series {
  const out = empty(values.length);
  if (period < 1) return out;
  for (let i = period - 1; i < values.length; i += 1) {
    let sum = 0;
    let ok = true;
    for (let j = i - period + 1; j <= i; j += 1) {
      const v = values[j];
      if (v === null || v === undefined) {
        ok = false;
        break;
      }
      sum += v;
    }
    if (ok) out[i] = finite(sum / period);
  }
  return out;
}

export interface MacdResult {
  macd: Series;
  signal: Series;
  histogram: Series;
}

/**
 * MACD = EMA(fast) − EMA(slow) of the close, signal = EMA(signal) of the MACD line, histogram = MACD − signal.
 * Each EMA is seeded with the SMA of its first window, so MACD starts at index slow−1 and the signal
 * at slow+signal−2 (0-based).
 */
export function macdSeries(candles: readonly MarketCandle[], fast = 12, slow = 26, signalPeriod = 9): MacdResult {
  const n = candles.length;
  const closes: Series = candles.map((c) => finite(Number(c.close)));
  const macd = empty(n);
  const signal = empty(n);
  const histogram = empty(n);
  if (fast < 1 || slow <= fast || signalPeriod < 1 || closes.some((v) => v === null)) return { macd, signal, histogram };
  const f = emaOf(closes, fast);
  const s = emaOf(closes, slow);
  for (let i = 0; i < n; i += 1) {
    const a = f[i];
    const b = s[i];
    if (a !== null && a !== undefined && b !== null && b !== undefined) macd[i] = a - b;
  }
  const sig = emaOf(macd, signalPeriod);
  for (let i = 0; i < n; i += 1) {
    const m = macd[i];
    const g = sig[i];
    if (g !== null && g !== undefined) {
      signal[i] = g;
      histogram[i] = (m as number) - g;
    }
  }
  return { macd, signal, histogram };
}

export interface StochasticResult {
  k: Series;
  d: Series;
}

/**
 * Slow Stochastic (14, 3, 3): raw %K = (close − lowest low) / (highest high − lowest low) · 100 over
 * `period` candles; %K = SMA(raw, smooth); %D = SMA(%K, dPeriod). A flat window (high = low) gives 50.
 * First %K at index period+smooth−2, first %D at period+smooth+dPeriod−3 (0-based).
 */
export function stochasticSeries(candles: readonly MarketCandle[], period = 14, smooth = 3, dPeriod = 3): StochasticResult {
  const n = candles.length;
  const raw = empty(n);
  if (period < 1 || smooth < 1 || dPeriod < 1) return { k: empty(n), d: empty(n) };
  for (let i = period - 1; i < n; i += 1) {
    let hi = -Infinity;
    let lo = Infinity;
    for (let j = i - period + 1; j <= i; j += 1) {
      hi = Math.max(hi, Number((candles[j] as MarketCandle).high));
      lo = Math.min(lo, Number((candles[j] as MarketCandle).low));
    }
    const close = Number((candles[i] as MarketCandle).close);
    if (!Number.isFinite(hi) || !Number.isFinite(lo) || !Number.isFinite(close)) continue;
    raw[i] = hi === lo ? 50 : Math.min(100, Math.max(0, ((close - lo) / (hi - lo)) * 100));
  }
  const k = smaOf(raw, smooth);
  const d = smaOf(k, dPeriod);
  return { k, d };
}

const DAY_MS = 86_400_000;

/** Session of a candle: the UTC day. Intervals of a day or more have no intraday session. */
export function sessionOf(openTime: number): number {
  return Math.floor(openTime / DAY_MS);
}

/**
 * VWAP per session: cumulative Σ(typical price · volume) / Σ volume, where typical = (high+low+close)/3,
 * restarting at every UTC day. Null for a candle whose session has no volume yet. `intervalMs` ≥ 1 day
 * would make every candle its own session (VWAP = typical price, meaningless), so nothing is returned.
 */
export function vwapSeries(candles: readonly MarketCandle[], intervalMs = 0): Series {
  const out = empty(candles.length);
  if (intervalMs >= DAY_MS) return out;
  let session = Number.NaN;
  let pv = 0;
  let vol = 0;
  for (let i = 0; i < candles.length; i += 1) {
    const c = candles[i] as MarketCandle;
    const s = sessionOf(c.openTime);
    if (s !== session) {
      session = s;
      pv = 0;
      vol = 0;
    }
    const typical = (Number(c.high) + Number(c.low) + Number(c.close)) / 3;
    const v = Number(c.volume);
    if (!Number.isFinite(typical) || !Number.isFinite(v) || v < 0) continue;
    pv += typical * v;
    vol += v;
    if (vol > 0) out[i] = finite(pv / vol);
  }
  return out;
}

export const INTERVAL_MS: Record<string, number> = { '1m': 60_000, '5m': 300_000, '15m': 900_000, '1h': 3_600_000, '4h': 14_400_000, '1d': DAY_MS, '1w': 7 * DAY_MS };

/** Line segments of a pane series mapped through `y`; a segment needs both ends defined and (optionally) in the same session. */
export function paneSegments(layout: CandleLayout, values: Series, y: (v: number) => number | null, sameGroup?: (a: number, b: number) => boolean): Segment[] {
  const pts = layout.boxes.map((b) => {
    const v = values[b.index];
    if (v === null || v === undefined) return null;
    const py = y(v);
    return py === null ? null : { x: b.x, y: py, index: b.index };
  });
  const out: Segment[] = [];
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    if (a && b && (sameGroup === undefined || sameGroup(a.index, b.index))) out.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y });
  }
  return out;
}

/** Symmetric vertical scale of the MACD pane: ± the largest absolute value in view (never 0). */
export function macdScale(layout: CandleLayout, result: MacdResult): number {
  let m = 0;
  for (const b of layout.boxes) {
    for (const s of [result.macd, result.signal, result.histogram]) {
      const v = s[b.index];
      if (v !== null && v !== undefined) m = Math.max(m, Math.abs(v));
    }
  }
  return m > 0 ? m : 1;
}
