import type { ChartPeriod, PricePoint } from '../types/market';

export const CHART_PERIODS: readonly ChartPeriod[] = ['24H', '7D', '30D', '90D', '1Y'];

/** Названия периодов для текстов на экране. */
export const PERIOD_LABELS: Readonly<Record<ChartPeriod, string>> = {
  '24H': '24 часа',
  '7D': '7 дней',
  '30D': '30 дней',
  '90D': '90 дней',
  '1Y': '1 год',
};
export const DEFAULT_CHART_PERIOD: ChartPeriod = '24H';

export interface PriceRange {
  readonly min: number;
  readonly max: number;
}

/** Минимальная и максимальная цена в ряду; null, если точек нет. */
export function getPriceRange(points: readonly PricePoint[]): PriceRange | null {
  if (points.length === 0) return null;
  let min = points[0].price;
  let max = points[0].price;
  for (const { price } of points) {
    if (price < min) min = price;
    if (price > max) max = price;
  }
  return { min, max };
}

/** Изменение цены за период в процентах (по первой и последней точке). null, если посчитать нельзя. */
export function periodChangePercent(points: readonly PricePoint[]): number | null {
  if (points.length < 2) return null;
  const first = points[0].price;
  const last = points[points.length - 1].price;
  if (first === 0) return null;
  return ((last - first) / first) * 100;
}

/**
 * Уменьшает число точек для рисования. Ряд делится на `buckets` частей, из каждой берутся
 * самая низкая и самая высокая точки, поэтому пики и провалы не теряются. Первая и последняя точки сохраняются.
 */
export function downsample(points: readonly PricePoint[], buckets: number): PricePoint[] {
  if (points.length <= buckets * 2) return [...points];
  const keep = new Set<number>([0, points.length - 1]);
  const size = points.length / buckets;
  for (let b = 0; b < buckets; b++) {
    const start = Math.floor(b * size);
    const end = Math.min(points.length, Math.floor((b + 1) * size));
    if (start >= end) continue;
    let minIndex = start;
    let maxIndex = start;
    for (let i = start + 1; i < end; i++) {
      if (points[i].price < points[minIndex].price) minIndex = i;
      if (points[i].price > points[maxIndex].price) maxIndex = i;
    }
    keep.add(minIndex);
    keep.add(maxIndex);
  }
  return [...keep].sort((a, b) => a - b).map((index) => points[index]);
}

/** Один отрезок ломаной: прямоугольник длиной `length`, повёрнутый на `angleRad` вокруг своего центра. */
export interface LineSegment {
  readonly left: number;
  readonly top: number;
  readonly length: number;
  readonly angleRad: number;
}

export interface ChartPoint {
  readonly x: number;
  readonly y: number;
}

export interface ChartGeometry {
  readonly segments: LineSegment[];
  /** Координаты последней точки (для маркера). */
  readonly last: ChartPoint | null;
}

/** Переводит точку ряда в координаты на экране. index нужен, если все точки имеют одно и то же время. */
export type Projector = (point: PricePoint, index: number) => ChartPoint;

/**
 * Создаёт функцию перевода «цена и время → пиксели».
 * По горизонтали точки расставляются по времени, по вертикали — между минимумом и максимумом.
 * null, если график рисовать нельзя (меньше двух точек или нет размера).
 */
export function createProjector(
  points: readonly PricePoint[],
  width: number,
  height: number,
  padding: number,
): Projector | null {
  const range = getPriceRange(points);
  if (points.length < 2 || range === null || width <= 0 || height <= 0) return null;
  const innerWidth = Math.max(width - 2 * padding, 1);
  const innerHeight = Math.max(height - 2 * padding, 1);
  const startTime = points[0].time;
  const timeSpan = points[points.length - 1].time - startTime;
  const priceSpan = range.max - range.min;
  const count = points.length;
  return (point, index) => ({
    x: padding + (timeSpan > 0 ? (point.time - startTime) / timeSpan : index / (count - 1)) * innerWidth,
    y: padding + (priceSpan > 0 ? 1 - (point.price - range.min) / priceSpan : 0.5) * innerHeight,
  });
}

/** Ближайшая по времени точка (ряд отсортирован по времени). null, если ряд пуст. */
export function findNearestIndex(points: readonly PricePoint[], time: number): number | null {
  if (points.length === 0) return null;
  let low = 0;
  let high = points.length - 1;
  while (high - low > 1) {
    const mid = (low + high) >> 1;
    if (points[mid].time < time) low = mid;
    else high = mid;
  }
  return Math.abs(points[low].time - time) <= Math.abs(points[high].time - time) ? low : high;
}

/** Какая точка ряда лежит под пальцем: x — координата касания внутри графика. */
export function findIndexAtX(
  points: readonly PricePoint[],
  x: number,
  width: number,
  padding: number,
): number | null {
  if (points.length < 2 || width <= 2 * padding) return null;
  const ratio = Math.min(1, Math.max(0, (x - padding) / (width - 2 * padding)));
  const startTime = points[0].time;
  const span = points[points.length - 1].time - startTime;
  if (span <= 0) return Math.round(ratio * (points.length - 1));
  return findNearestIndex(points, startTime + ratio * span);
}

/**
 * Строит отрезки линии по точкам. Без сторонних библиотек: линия рисуется тонкими повёрнутыми прямоугольниками.
 */
export function buildChartGeometry(
  points: readonly PricePoint[],
  width: number,
  height: number,
  padding: number,
  thickness: number,
): ChartGeometry {
  const project = createProjector(points, width, height, padding);
  if (project === null) return { segments: [], last: null };

  const xy = points.map((point, index) => project(point, index));
  const segments: LineSegment[] = [];
  for (let i = 0; i < xy.length - 1; i++) {
    const a = xy[i];
    const b = xy[i + 1];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const length = Math.hypot(dx, dy);
    if (length === 0) continue;
    segments.push({
      left: (a.x + b.x) / 2 - length / 2,
      top: (a.y + b.y) / 2 - thickness / 2,
      length,
      angleRad: Math.atan2(dy, dx),
    });
  }
  return { segments, last: xy[xy.length - 1] };
}
