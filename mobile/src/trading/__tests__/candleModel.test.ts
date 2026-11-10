import type { MarketCandle } from '../../api/contracts';
import { bollingerBands, rsiSeries, boxAtX, candleChangePercent, clampView, indicatorSegments, layoutCandles, movingAverage, MAX_SLOT, MIN_SLOT, niceStep, panView, rangeChangePercent, tickDirection, visibleCandles, zoomView } from '../candleModel';

const H = 3_600_000;
const c = (i: number, open: number, high: number, low: number, close: number, volume = 1): MarketCandle => ({
  openTime: i * H,
  open: String(open),
  high: String(high),
  low: String(low),
  close: String(close),
  volume: String(volume),
});

describe('candles: what fits on screen', () => {
  it('keeps the newest candles, at least 7 px per candle', () => {
    const candles = Array.from({ length: 120 }, (_, i) => c(i, 100, 101, 99, 100));
    const shown = visibleCandles(candles, 350);
    expect(shown.length).toBe(50);
    expect(shown[shown.length - 1]?.openTime).toBe(119 * H);
    expect(visibleCandles(candles, 0).length).toBe(0);
  });
});

describe('candles: geometry', () => {
  it('rising and falling bodies, wicks span high–low, newest touches the right edge, volume scaled', () => {
    const layout = layoutCandles([c(0, 100, 110, 90, 105, 2), c(1, 105, 108, 95, 96, 4)], 200, 100);
    expect(layout === null).toBe(false);
    if (layout === null) return;
    const [a, b] = layout.boxes;
    expect(a?.rising).toBe(true);
    expect(b?.rising).toBe(false);
    // higher price → smaller y
    expect((a?.wickTop ?? 0) < (a?.bodyTop ?? 0)).toBe(true);
    expect(Math.round((b?.x ?? 0) + layout.slot / 2)).toBe(200);
    expect(b?.volumeHeight).toBeCloseTo(100 * 0.18 * 0.8, 5);
    expect(a?.volumeHeight).toBeCloseTo(100 * 0.18 * 0.4, 5);
    expect(layout.lastY).toBeCloseTo(layout.y(96), 5);
    expect(layout.grid.length > 0).toBe(true);
    for (const line of layout.grid) expect(line.price >= layout.min && line.price <= layout.max).toBe(true);
  });

  it('flat market and too few candles do not divide by zero or draw a fake chart', () => {
    expect(layoutCandles([c(0, 100, 100, 100, 100)], 200, 100)).toBe(null);
    const flat = layoutCandles([c(0, 100, 100, 100, 100), c(1, 100, 100, 100, 100)], 200, 100);
    expect(flat === null).toBe(false);
    for (const box of flat?.boxes ?? []) expect(Number.isFinite(box.bodyTop)).toBe(true);
  });

  it('finger position picks the nearest candle, clamped to the ends', () => {
    const layout = layoutCandles([c(0, 1, 2, 1, 2), c(1, 2, 3, 2, 3), c(2, 3, 4, 3, 3.5)], 30, 50);
    if (layout === null) throw new Error('layout');
    expect(boxAtX(layout, -100)?.index).toBe(0);
    expect(boxAtX(layout, layout.boxes[1]?.x ?? 0)?.index).toBe(1);
    expect(boxAtX(layout, 10_000)?.index).toBe(2);
  });
});

describe('candles: numbers', () => {
  it('nice grid steps and changes', () => {
    expect(niceStep(1000)).toBe(250);
    expect(niceStep(7)).toBe(2);
    expect(niceStep(0)).toBe(0);
    expect(candleChangePercent(c(0, 200, 210, 190, 210))).toBe(5);
    expect(candleChangePercent(c(0, 0, 1, 0, 1))).toBe(null);
    expect(rangeChangePercent([c(0, 100, 1, 1, 1), c(1, 1, 1, 1, 90)])).toBe(-10);
    expect(rangeChangePercent([c(0, 100, 1, 1, 1)])).toBe(null);
  });

  it('price tick direction', () => {
    expect(tickDirection('100', '100.5')).toBe('up');
    expect(tickDirection('100', '99')).toBe('down');
    expect(tickDirection('100', '100.0')).toBe(null);
    expect(tickDirection(null, '1')).toBe(null);
  });
});

describe('candles: zoom and history scroll (Phase 5 M3)', () => {
  const many = Array.from({ length: 200 }, (_, i) => c(i, 100 + i, 102 + i, 99 + i, 101 + i));

  it('dragging right shows older candles; the newest visible moves back by dx / slot', () => {
    const view = panView({ slot: 7, offset: 0 }, 70, many.length, 350);
    expect(view.offset).toBe(10);
    const shown = visibleCandles(many, 350, view);
    expect(shown[shown.length - 1]?.openTime).toBe(189 * H);
    expect(shown.length).toBe(50);
  });

  it('cannot scroll past the newest candle or beyond the oldest (10 stay visible)', () => {
    expect(panView({ slot: 7, offset: 0 }, -500, many.length, 350).offset).toBe(0);
    const far = panView({ slot: 7, offset: 0 }, 1e6, many.length, 350);
    expect(far.offset).toBe(190);
    expect(visibleCandles(many, 350, far).length).toBe(10);
  });

  it('zoom keeps 4–24 px per candle; zooming in shows fewer candles', () => {
    expect(zoomView({ slot: 7, offset: 0 }, 100, many.length, 350).slot).toBe(MAX_SLOT);
    expect(zoomView({ slot: 7, offset: 0 }, 0.01, many.length, 350).slot).toBe(MIN_SLOT);
    expect(visibleCandles(many, 350, { slot: 14, offset: 0 }).length).toBe(25);
    expect(clampView({ slot: 7, offset: 3.6 }, many.length, 350).offset).toBe(4);
  });

  it('the "now" line follows the latest price even when scrolled back', () => {
    const layout = layoutCandles(many, 350, 200, { slot: 7, offset: 100 });
    expect(layout?.latest?.openTime).toBe(199 * H);
    expect((layout?.lastY ?? 0) < 0).toBe(true); // far above the old visible range: drawn only when inside
  });
});

describe('indicators: moving averages of the close', () => {
  const series = [1, 2, 3, 4, 5, 6].map((v, i) => c(i, v, v, v, v));
  it('SMA: mean of the last N closes, null until N candles exist', () => {
    expect(movingAverage(series, 3, 'SMA')).toEqual([null, null, 2, 3, 4, 5]);
  });
  it('EMA: seeded with the SMA, then k = 2/(N+1)', () => {
    const ema = movingAverage(series, 3, 'EMA');
    expect(ema.slice(0, 2)).toEqual([null, null]);
    expect(ema[2]).toBe(2);
    expect(ema[3]).toBeCloseTo(3, 10); // 4·0.5 + 2·0.5
    expect(ema[5]).toBeCloseTo(5, 10);
  });
  it('too little history → no line at all', () => {
    expect(movingAverage(series.slice(0, 2), 3, 'SMA')).toEqual([null, null]);
  });
  it('segments join consecutive visible points and skip gaps', () => {
    const layout = layoutCandles(series, 300, 200)!;
    const segs = indicatorSegments(layout, movingAverage(series, 3, 'SMA'), 200);
    expect(segs.length).toBe(3); // 4 defined points → 3 segments
    expect(segs.every((s) => s.x2 > s.x1)).toBe(true);
  });
});

describe('Phase 11 chart indicators', () => {
  const series = (closes: number[]): MarketCandle[] => closes.map((v, i) => c(i, v, v, v, v));
  it('Bollinger bands: flat prices → bands on the price; null before 20 candles', () => {
    const { upper, lower } = bollingerBands(series(Array.from({ length: 25 }, () => 10)));
    expect(upper[18]).toBe(null);
    expect([upper[19], lower[24]]).toEqual([10, 10]);
  });
  it('RSI: only rises → 100, flat → 50, aligned with the candles (null for the first 14)', () => {
    const up = rsiSeries(series(Array.from({ length: 20 }, (_, i) => i + 1)));
    expect(up[13]).toBe(null);
    expect(up[19]).toBe(100);
    expect(rsiSeries(series(Array.from({ length: 20 }, () => 5)))[19]).toBe(50);
  });
});
