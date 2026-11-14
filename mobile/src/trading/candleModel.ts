import type { CandleInterval, MarketCandle } from '../api/contracts';

/**
 * Geometry of the candlestick chart, kept free of React Native so it can be tested in Node.
 * Prices arrive as decimal strings; drawing needs only screen precision, so Number is fine here
 * (the numbers shown as text still come from the original strings).
 */
export interface CandleBox {
  readonly index: number;
  readonly candle: MarketCandle;
  /** Centre of the candle, px from the left edge of the plot. */
  readonly x: number;
  readonly bodyTop: number;
  readonly bodyHeight: number;
  readonly wickTop: number;
  readonly wickHeight: number;
  readonly volumeHeight: number;
  readonly rising: boolean;
}

export interface CandleLayout {
  readonly boxes: CandleBox[];
  /** Width of one candle slot and of its body, px. */
  readonly slot: number;
  readonly bodyWidth: number;
  readonly min: number;
  readonly max: number;
  /** y of a price inside the price area. */
  readonly y: (price: number) => number;
  /** Horizontal guide lines: round prices inside the visible range. */
  readonly grid: { price: number; y: number }[];
  /** y of the latest close (the "now" line), also when scrolled back into history. */
  readonly lastY: number | null;
  /** The newest candle of the data set (not necessarily visible). */
  readonly latest: MarketCandle | null;
}

export const MIN_SLOT = 4;
export const MAX_SLOT = 24;
export const DEFAULT_SLOT = 7;
export const VOLUME_SHARE = 0.18;

/**
 * What part of the history is on screen (Phase 5 M3): `slot` = px per candle (zoom), `offset` =
 * how many newest candles are scrolled off to the right (0 = the latest candle touches the axis).
 */
export interface ChartView {
  readonly slot: number;
  readonly offset: number;
}

export const DEFAULT_VIEW: ChartView = { slot: DEFAULT_SLOT, offset: 0 };

/** Keeps a view inside the data: zoom between MIN_SLOT and MAX_SLOT, at least 10 candles visible. */
export function clampView(view: ChartView, total: number, width: number): ChartView {
  const slot = Math.min(MAX_SLOT, Math.max(MIN_SLOT, view.slot));
  const fit = Math.max(1, Math.floor(width / slot));
  const maxOffset = Math.max(0, total - Math.min(fit, 10));
  const offset = Math.min(maxOffset, Math.max(0, Math.round(view.offset)));
  return { slot, offset };
}

/** Zoom by a factor around the newest visible candle (pinch or the −/+ buttons). */
export function zoomView(view: ChartView, factor: number, total: number, width: number): ChartView {
  return clampView({ slot: view.slot * factor, offset: view.offset }, total, width);
}

/** Pan by a horizontal finger movement: dragging right shows older candles. */
export function panView(start: ChartView, dx: number, total: number, width: number): ChartView {
  return clampView({ slot: start.slot, offset: start.offset + dx / start.slot }, total, width);
}

/** Candles that fit the view, newest on the right. */
export function visibleCandles(candles: readonly MarketCandle[], width: number, view: ChartView = DEFAULT_VIEW): MarketCandle[] {
  if (width <= 0) return [];
  const v = clampView(view, candles.length, width);
  const fit = Math.max(1, Math.floor(width / v.slot));
  const end = candles.length - v.offset;
  return candles.slice(Math.max(0, end - fit), end);
}

/** A "nice" step (1, 2, 2.5, 5 × 10^n) giving about `target` lines between min and max. */
export function niceStep(range: number, target = 4): number {
  if (!(range > 0) || !Number.isFinite(range)) return 0;
  const raw = range / target;
  const power = 10 ** Math.floor(Math.log10(raw));
  const unit = raw / power;
  const nice = unit <= 1 ? 1 : unit <= 2 ? 2 : unit <= 2.5 ? 2.5 : unit <= 5 ? 5 : 10;
  return nice * power;
}

export function layoutCandles(candles: readonly MarketCandle[], width: number, height: number, view: ChartView = DEFAULT_VIEW): CandleLayout | null {
  const shown = visibleCandles(candles, width, view);
  if (shown.length < 2 || height <= 0) return null;
  const v = clampView(view, candles.length, width);
  // Fewer candles than the zoom allows (short history): spread them, but never wider than MAX_SLOT.
  const slot = Math.min(MAX_SLOT, Math.max(v.slot, width / shown.length));
  const bodyWidth = Math.max(3, Math.floor(slot * 0.62));
  const lows = shown.map((c) => Number(c.low));
  const highs = shown.map((c) => Number(c.high));
  let min = Math.min(...lows);
  let max = Math.max(...highs);
  if (!Number.isFinite(min) || !Number.isFinite(max)) return null;
  if (max === min) {
    // Flat market: give the line some room instead of dividing by zero.
    const pad = max === 0 ? 1 : Math.abs(max) * 0.001;
    min -= pad;
    max += pad;
  }
  const pricePad = (max - min) * 0.06;
  min -= pricePad;
  max += pricePad;
  const priceHeight = height * (1 - VOLUME_SHARE);
  const y = (price: number) => ((max - price) / (max - min)) * priceHeight;
  const maxVolume = Math.max(...shown.map((c) => Number(c.volume) || 0));
  const volumeArea = height * VOLUME_SHARE * 0.8;
  const offset = width - shown.length * slot; // right-aligned: the newest candle touches the price axis
  const boxes = shown.map((candle, i) => {
    const open = Number(candle.open);
    const close = Number(candle.close);
    const top = y(Math.max(open, close));
    const bottom = y(Math.min(open, close));
    const wickTop = y(Number(candle.high));
    return {
      index: candles.length - v.offset - shown.length + i,
      candle,
      x: offset + i * slot + slot / 2,
      bodyTop: top,
      bodyHeight: Math.max(1, bottom - top),
      wickTop,
      wickHeight: Math.max(1, y(Number(candle.low)) - wickTop),
      volumeHeight: maxVolume > 0 ? Math.max(1, ((Number(candle.volume) || 0) / maxVolume) * volumeArea) : 0,
      rising: close >= open,
    };
  });
  const step = niceStep(max - min, 6);
  const grid: { price: number; y: number }[] = [];
  if (step > 0) for (let p = Math.ceil(min / step) * step; p <= max; p += step) grid.push({ price: p, y: y(p) });
  const latest = candles[candles.length - 1] ?? null;
  return { boxes, slot, bodyWidth, min, max, y, grid, lastY: latest === null ? null : y(Number(latest.close)), latest };
}

/** The candle under a finger at x (clamped to the visible candles). */
export function boxAtX(layout: CandleLayout, x: number): CandleBox | null {
  if (layout.boxes.length === 0) return null;
  const first = layout.boxes[0]!;
  const i = Math.round((x - first.x) / layout.slot);
  return layout.boxes[Math.min(layout.boxes.length - 1, Math.max(0, i))] ?? null;
}

/** Change of one candle, % with 2 decimals; null when it can not be computed. */
export function candleChangePercent(candle: MarketCandle): number | null {
  const open = Number(candle.open);
  const close = Number(candle.close);
  if (!(open > 0) || !Number.isFinite(close)) return null;
  return Math.round(((close - open) / open) * 10_000) / 100;
}

/** Change from the first visible open to the last close (what the period header shows). */
export function rangeChangePercent(candles: readonly MarketCandle[]): number | null {
  const first = candles[0];
  const last = candles[candles.length - 1];
  if (first === undefined || last === undefined || first === last) return null;
  return candleChangePercent({ ...last, open: first.open });
}

/** Digits after the point for axis labels, from the size of the price. */
export function priceDigits(price: number): number {
  if (price >= 1000) return 1;
  if (price >= 1) return 2;
  if (price >= 0.01) return 4;
  return 6;
}

const INTERVAL_LABEL: Record<CandleInterval, string> = { '1m': '1 мин', '5m': '5 мин', '15m': '15 мин', '1h': '1 час', '4h': '4 часа', '1d': '1 день', '1w': '1 неделя' };

export function intervalLabel(interval: CandleInterval): string {
  return INTERVAL_LABEL[interval];
}

/** Time of a candle for the readout: date for daily candles, date and time otherwise (local time). */
export function candleTime(openTime: number, interval: CandleInterval): string {
  const d = new Date(openTime);
  const pad = (n: number) => String(n).padStart(2, '0');
  const date = `${pad(d.getDate())}.${pad(d.getMonth() + 1)}`;
  return interval === '1d' || interval === '1w' ? date : `${date} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Direction of a price tick compared with the previous value (for the price flash and arrow). */
export function tickDirection(previous: string | null | undefined, next: string | null | undefined): 'up' | 'down' | null {
  if (previous === null || previous === undefined || next === null || next === undefined) return null;
  const a = Number(previous);
  const b = Number(next);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a === b) return null;
  return b > a ? 'up' : 'down';
}

/** Chart indicators of the terminal: simple and exponential moving averages of the close. */
export type IndicatorKind = 'SMA' | 'EMA';
export interface IndicatorSpec {
  readonly id: string;
  readonly kind: IndicatorKind;
  readonly period: number;
  readonly label: string;
}
export const INDICATORS: readonly IndicatorSpec[] = [
  { id: 'ma7', kind: 'SMA', period: 7, label: 'MA 7' },
  { id: 'ma25', kind: 'SMA', period: 25, label: 'MA 25' },
  { id: 'ema20', kind: 'EMA', period: 20, label: 'EMA 20' },
];

/**
 * Moving average of the close, aligned with `candles` (null where there is not enough history yet).
 * SMA = mean of the last N closes; EMA starts from the SMA of the first N and then
 * EMA = close·k + EMA_prev·(1−k), k = 2/(N+1) — the usual exchange definitions.
 */
export function movingAverage(candles: readonly MarketCandle[], period: number, kind: IndicatorKind): (number | null)[] {
  const closes = candles.map((c) => Number(c.close));
  const out: (number | null)[] = new Array(closes.length).fill(null);
  if (period < 1 || closes.length < period) return out;
  let sum = 0;
  for (let i = 0; i < closes.length; i += 1) {
    sum += closes[i] as number;
    if (i >= period) sum -= closes[i - period] as number;
    if (i >= period - 1) out[i] = sum / period;
  }
  if (kind === 'EMA') {
    const k = 2 / (period + 1);
    let ema = out[period - 1] as number;
    for (let i = period; i < closes.length; i += 1) {
      ema = (closes[i] as number) * k + ema * (1 - k);
      out[i] = ema;
    }
  }
  return out.map((v) => (v === null || !Number.isFinite(v) ? null : v));
}

/**
 * Line segments of an indicator over the visible candles (px). A segment is drawn only when both ends
 * exist and lie inside the price area, so the line never runs over the volume bars or the axis.
 */
export function indicatorSegments(layout: CandleLayout, values: readonly (number | null)[], priceHeight: number): { x1: number; y1: number; x2: number; y2: number }[] {
  const points = layout.boxes.map((b) => {
    const v = values[b.index];
    if (v === null || v === undefined) return null;
    const y = layout.y(v);
    return y >= 0 && y <= priceHeight ? { x: b.x, y } : null;
  });
  const out: { x1: number; y1: number; x2: number; y2: number }[] = [];
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1];
    const b = points[i];
    if (a && b) out.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y });
  }
  return out;
}

/** Share of the chart height used by prices (the rest is the volume strip). */
export const PRICE_SHARE = 1 - VOLUME_SHARE;

/** Phase 11: Bollinger bands (period 20, ±2σ of the close), aligned with `candles`. */
export function bollingerBands(candles: readonly MarketCandle[], period = 20, width = 2): { upper: (number | null)[]; lower: (number | null)[] } {
  const closes = candles.map((c) => Number(c.close));
  const upper: (number | null)[] = new Array(closes.length).fill(null);
  const lower: (number | null)[] = new Array(closes.length).fill(null);
  for (let i = period - 1; i < closes.length; i += 1) {
    const window = closes.slice(i - period + 1, i + 1);
    const mean = window.reduce((a, b) => a + b, 0) / period;
    const sd = Math.sqrt(window.reduce((a, b) => a + (b - mean) ** 2, 0) / period);
    if (Number.isFinite(mean) && Number.isFinite(sd)) {
      upper[i] = mean + width * sd;
      lower[i] = mean - width * sd;
    }
  }
  return { upper, lower };
}

/** Phase 11: RSI (Wilder, period 14) aligned with `candles` — the same formula the server gives AI. */
export function rsiSeries(candles: readonly MarketCandle[], period = 14): (number | null)[] {
  const closes = candles.map((c) => Number(c.close));
  const out: (number | null)[] = new Array(closes.length).fill(null);
  if (closes.length < period + 1) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i += 1) {
    const d = (closes[i] as number) - (closes[i - 1] as number);
    if (d >= 0) gain += d;
    else loss -= d;
  }
  gain /= period;
  loss /= period;
  const value = () => (loss === 0 ? (gain === 0 ? 50 : 100) : 100 - 100 / (1 + gain / loss));
  out[period] = value();
  for (let i = period + 1; i < closes.length; i += 1) {
    const d = (closes[i] as number) - (closes[i - 1] as number);
    gain = (gain * (period - 1) + Math.max(d, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-d, 0)) / period;
    out[i] = value();
  }
  return out;
}

/** RSI pane line segments (0 at the bottom, 100 at the top) over the visible candles. */
export function rsiSegments(layout: CandleLayout, values: readonly (number | null)[], paneHeight: number): { x1: number; y1: number; x2: number; y2: number }[] {
  const y = (v: number) => paneHeight * (1 - v / 100);
  const points = layout.boxes.map((b) => {
    const v = values[b.index];
    return v === null || v === undefined ? null : { x: b.x, y: y(v) };
  });
  const out: { x1: number; y1: number; x2: number; y2: number }[] = [];
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1];
    const b = points[i];
    if (a && b) out.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y });
  }
  return out;
}
