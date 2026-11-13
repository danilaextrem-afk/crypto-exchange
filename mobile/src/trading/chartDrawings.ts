import type { CandleInterval, MarketCandle } from '../api/contracts';
import type { CandleLayout } from './candleModel';
import { PRICE_SHARE } from './candleModel';

/**
 * Drawing tools of the terminal chart (trend line, horizontal level), kept free of React Native so
 * the geometry can be tested in Node. Anchors live in DATA coordinates (candle time in ms + price),
 * never in pixels, so a drawing stays on its candles when the chart is zoomed, scrolled or switched
 * to another timeframe. Pixels exist only inside a Projection built from the current layout.
 */

/** Colours are theme tokens (resolved with `colors[token]` at render time), never raw values. */
export const DRAWING_COLOR_TOKENS = ['accent', 'warning', 'indicatorB', 'indicatorC'] as const;
export type DrawingColorToken = (typeof DRAWING_COLOR_TOKENS)[number];
export const DEFAULT_DRAWING_COLOR: DrawingColorToken = 'accent';

/** Hard cap of drawings per trading pair (a phone must stay responsive; storage stays small). */
export const MAX_DRAWINGS_PER_PAIR = 30;
/** 44 pt touch target: radius 22 around a handle or a line. */
export const HIT_RADIUS = 22;
/** A trend line shorter than this (px) is treated as an accidental tap and not created. */
export const MIN_TREND_LENGTH = 16;

export interface Anchor {
  /** Candle time, ms since epoch (UTC). */
  readonly t: number;
  readonly p: number;
}
export interface TrendLine {
  readonly id: string;
  readonly kind: 'trend';
  readonly a: Anchor;
  readonly b: Anchor;
  readonly color: DrawingColorToken;
}
export interface LevelLine {
  readonly id: string;
  readonly kind: 'level';
  readonly p: number;
  readonly color: DrawingColorToken;
}
export type Drawing = TrendLine | LevelLine;
export type DrawTool = 'trend' | 'level';

export const INTERVAL_MS: Record<CandleInterval, number> = {
  '1m': 60_000,
  '5m': 300_000,
  '15m': 900_000,
  '1h': 3_600_000,
  '4h': 14_400_000,
  '1d': 86_400_000,
  '1w': 604_800_000,
};

export interface Point {
  readonly x: number;
  readonly y: number;
}

/** Data ↔ pixel transforms for the current layout. */
export interface Projection {
  readonly timeToX: (t: number) => number;
  readonly xToTime: (x: number) => number;
  readonly priceToY: (p: number) => number;
  readonly yToPrice: (y: number) => number;
  readonly plotWidth: number;
  /** Height of the price area (the volume strip below it is not part of it). */
  readonly priceHeight: number;
}

/**
 * Builds the projection of a layout. Returns null when there is nothing to project onto
 * (no candles / no layout): drawings are then not drawn at all, never with made-up values.
 */
export function makeProjection(layout: CandleLayout | null, interval: CandleInterval, plotWidth: number, height: number): Projection | null {
  if (layout === null || layout.boxes.length === 0 || !(plotWidth > 0) || !(height > 0)) return null;
  const ref = layout.boxes[0]!;
  const ms = INTERVAL_MS[interval];
  const priceHeight = height * PRICE_SHARE;
  const span = layout.max - layout.min;
  if (!(span > 0) || !(layout.slot > 0)) return null;
  return {
    timeToX: (t) => ref.x + ((t - ref.candle.openTime) / ms) * layout.slot,
    xToTime: (x) => ref.candle.openTime + ((x - ref.x) / layout.slot) * ms,
    priceToY: (p) => layout.y(p),
    yToPrice: (y) => layout.max - (y / priceHeight) * span,
    plotWidth,
    priceHeight,
  };
}

/** Where a drawing may be anchored: a little beyond the loaded history, positive finite prices. */
export interface AnchorBounds {
  readonly minT: number;
  readonly maxT: number;
}
export function anchorBounds(candles: readonly MarketCandle[], interval: CandleInterval): AnchorBounds | null {
  const first = candles[0];
  const last = candles[candles.length - 1];
  if (first === undefined || last === undefined) return null;
  const pad = INTERVAL_MS[interval] * 500;
  return { minT: first.openTime - pad, maxT: last.openTime + pad };
}

const MIN_PRICE = 1e-9;
const MAX_PRICE = 1e12;
export function clampPrice(p: number): number {
  if (!Number.isFinite(p)) return MIN_PRICE;
  return Math.min(MAX_PRICE, Math.max(MIN_PRICE, p));
}
export function clampAnchor(anchor: Anchor, bounds: AnchorBounds): Anchor {
  const t = Number.isFinite(anchor.t) ? Math.min(bounds.maxT, Math.max(bounds.minT, anchor.t)) : bounds.maxT;
  return { t, p: clampPrice(anchor.p) };
}

export function anchorAt(proj: Projection, point: Point, bounds: AnchorBounds): Anchor {
  return clampAnchor({ t: proj.xToTime(point.x), p: proj.yToPrice(point.y) }, bounds);
}

let counter = 0;
export function newDrawingId(now = Date.now()): string {
  counter = (counter + 1) % 1_000_000;
  return `d${now.toString(36)}${counter.toString(36)}`;
}

export function makeTrend(a: Anchor, b: Anchor, color: DrawingColorToken = DEFAULT_DRAWING_COLOR, id = newDrawingId()): TrendLine {
  return { id, kind: 'trend', a, b, color };
}
export function makeLevel(p: number, color: DrawingColorToken = DEFAULT_DRAWING_COLOR, id = newDrawingId()): LevelLine {
  return { id, kind: 'level', p: clampPrice(p), color };
}

/** Adds a drawing unless the per-pair cap is reached. */
export function addDrawing(list: readonly Drawing[], drawing: Drawing, cap = MAX_DRAWINGS_PER_PAIR): { list: Drawing[]; added: boolean } {
  if (list.length >= cap) return { list: [...list], added: false };
  return { list: [...list, drawing], added: true };
}
export function removeDrawing(list: readonly Drawing[], id: string): Drawing[] {
  return list.filter((d) => d.id !== id);
}
export function recolorDrawing(list: readonly Drawing[], id: string, color: DrawingColorToken): Drawing[] {
  return list.map((d) => (d.id === id ? { ...d, color } : d));
}

export type HitPart = 'a' | 'b' | 'body' | 'level';
export interface Hit {
  readonly id: string;
  readonly part: HitPart;
}

/** Distance from a point to a segment, px. */
export function distanceToSegment(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(p.x - a.x, p.y - a.y);
  const k = Math.min(1, Math.max(0, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
  return Math.hypot(p.x - (a.x + k * dx), p.y - (a.y + k * dy));
}

/**
 * What is under a finger/mouse at `point`. Anchor handles win over line bodies (so the ends of a
 * line stay grabbable where lines cross); the closest wins inside each group. The default radius is
 * 22 px = a 44 pt touch target. Null projection (no candles) hits nothing.
 */
export function hitTest(drawings: readonly Drawing[], proj: Projection | null, point: Point, radius = HIT_RADIUS): Hit | null {
  if (proj === null || point.x < 0 || point.x > proj.plotWidth) return null;
  let bestHandle: { hit: Hit; d: number } | null = null;
  let bestBody: { hit: Hit; d: number } | null = null;
  for (const d of drawings) {
    if (d.kind === 'level') {
      const dist = Math.abs(proj.priceToY(d.p) - point.y);
      if (dist <= radius && (bestBody === null || dist < bestBody.d)) bestBody = { hit: { id: d.id, part: 'level' }, d: dist };
      continue;
    }
    const a = { x: proj.timeToX(d.a.t), y: proj.priceToY(d.a.p) };
    const b = { x: proj.timeToX(d.b.t), y: proj.priceToY(d.b.p) };
    for (const [part, pt] of [['a', a], ['b', b]] as const) {
      const dist = Math.hypot(pt.x - point.x, pt.y - point.y);
      if (dist <= radius && (bestHandle === null || dist < bestHandle.d)) bestHandle = { hit: { id: d.id, part }, d: dist };
    }
    const dist = distanceToSegment(point, a, b);
    if (dist <= radius && (bestBody === null || dist < bestBody.d)) bestBody = { hit: { id: d.id, part: 'body' }, d: dist };
  }
  return (bestHandle ?? bestBody)?.hit ?? null;
}

/**
 * Moves a drawing while dragging. `from` is the data point where the drag started, `to` the current one.
 * Handles follow `to`; the body of a trend line shifts by (to − from); a level follows the price of `to`.
 * A shift that would push an anchor out of bounds is ignored (the drawing never leaves the data range).
 */
export function dragDrawing(drawing: Drawing, part: HitPart, from: Anchor, to: Anchor, bounds: AnchorBounds): Drawing {
  if (drawing.kind === 'level') return { ...drawing, p: clampPrice(to.p) };
  if (part === 'a') return { ...drawing, a: clampAnchor(to, bounds) };
  if (part === 'b') return { ...drawing, b: clampAnchor(to, bounds) };
  const dt = to.t - from.t;
  const dp = to.p - from.p;
  const a = { t: drawing.a.t + dt, p: drawing.a.p + dp };
  const b = { t: drawing.b.t + dt, p: drawing.b.p + dp };
  const inside = (x: Anchor) => x.t >= bounds.minT && x.t <= bounds.maxT && x.p >= MIN_PRICE && x.p <= MAX_PRICE && Number.isFinite(x.p) && Number.isFinite(x.t);
  return inside(a) && inside(b) ? { ...drawing, a, b } : drawing;
}

/** Liang–Barsky: the part of a segment inside [0,w]×[0,h], or null. */
export function clipSegment(x1: number, y1: number, x2: number, y2: number, w: number, h: number): { x1: number; y1: number; x2: number; y2: number } | null {
  if (![x1, y1, x2, y2].every(Number.isFinite)) return null;
  const dx = x2 - x1;
  const dy = y2 - y1;
  let t0 = 0;
  let t1 = 1;
  const edges: [number, number][] = [[-dx, x1], [dx, w - x1], [-dy, y1], [dy, h - y1]];
  for (const [p, q] of edges) {
    if (p === 0) {
      if (q < 0) return null;
    } else {
      const r = q / p;
      if (p < 0) {
        if (r > t1) return null;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return null;
        if (r < t1) t1 = r;
      }
    }
  }
  return { x1: x1 + t0 * dx, y1: y1 + t0 * dy, x2: x1 + t1 * dx, y2: y1 + t1 * dy };
}

/** What to paint for one drawing: clipped pixel segments, handle positions, axis label. */
export interface DrawingShape {
  readonly id: string;
  readonly kind: 'trend' | 'level';
  readonly color: DrawingColorToken;
  readonly segment: { x1: number; y1: number; x2: number; y2: number } | null;
  readonly handles: Point[];
  /** Horizontal level only: y of its price label on the axis, and the price. */
  readonly label: { y: number; price: number } | null;
}

/** Shapes for the current projection; an empty list when there is no projection (candles unavailable). */
export function drawingShapes(drawings: readonly Drawing[], proj: Projection | null): DrawingShape[] {
  if (proj === null) return [];
  const out: DrawingShape[] = [];
  for (const d of drawings) {
    if (d.kind === 'level') {
      const y = proj.priceToY(d.p);
      const visible = y >= 0 && y <= proj.priceHeight;
      out.push({ id: d.id, kind: 'level', color: d.color, segment: visible ? { x1: 0, y1: y, x2: proj.plotWidth, y2: y } : null, handles: [], label: visible ? { y, price: d.p } : null });
      continue;
    }
    const a = { x: proj.timeToX(d.a.t), y: proj.priceToY(d.a.p) };
    const b = { x: proj.timeToX(d.b.t), y: proj.priceToY(d.b.p) };
    out.push({ id: d.id, kind: 'trend', color: d.color, segment: clipSegment(a.x, a.y, b.x, b.y, proj.plotWidth, proj.priceHeight), handles: [a, b], label: null });
  }
  return out;
}
