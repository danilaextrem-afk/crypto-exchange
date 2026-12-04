import type { CandleInterval, MarketCandle } from '../../api/contracts';
import { layoutCandles, movingAverage, rsiSeries, bollingerBands } from '../candleModel';
import {
  addDrawing, anchorAt, anchorBounds, clipSegment, dragDrawing, drawingShapes, hitTest, INTERVAL_MS, makeLevel, makeProjection, makeTrend, MAX_DRAWINGS_PER_PAIR, removeDrawing,
} from '../chartDrawings';
import { CHART_SETTINGS_KEY, defaultSettings, parseSettings, serializeSettings, setPairDrawings, wheelToView } from '../chartSettings';
import { loadChartSettings, saveChartSettings } from '../chartSettingsStorage';

const candlesFor = (interval: CandleInterval, n: number, start = 1_700_000_000_000): MarketCandle[] => {
  const ms = INTERVAL_MS[interval];
  return Array.from({ length: n }, (_, i) => {
    const base = 100 + Math.sin(i / 5) * 10;
    return { openTime: start + i * ms, open: String(base), high: String(base + 3), low: String(base - 3), close: String(base + 1), volume: '5' };
  });
};
const W = 400;
const H = 200;
const project = (interval: CandleInterval, candles: MarketCandle[]) => {
  const layout = layoutCandles(candles, W, H);
  const proj = makeProjection(layout, interval, W, H);
  if (layout === null || proj === null) throw new Error('no layout');
  return { layout, proj };
};

describe('chart drawings: transforms', () => {
  it('time/price round-trip and candle centres', () => {
    const candles = candlesFor('1h', 80);
    const { layout, proj } = project('1h', candles);
    for (const box of layout.boxes) expect(proj.timeToX(box.candle.openTime)).toBeCloseTo(box.x, 6);
    for (const t of [candles[10]!.openTime, candles[70]!.openTime + 1234567]) expect(proj.xToTime(proj.timeToX(t))).toBeCloseTo(t, 3);
    for (const p of [95.5, 100, 108.25]) expect(proj.yToPrice(proj.priceToY(p))).toBeCloseTo(p, 8);
  });
  it('no projection without candles', () => {
    expect(makeProjection(null, '1h', W, H)).toBe(null);
    expect(layoutCandles([], W, H)).toBe(null);
    const level = makeLevel(100);
    expect(drawingShapes([level], null)).toEqual([]);
    expect(hitTest([level], null, { x: 10, y: 10 })).toBe(null);
  });
  it('clips segments to the plot', () => {
    expect(clipSegment(-100, 50, 500, 50, 400, 100)).toEqual({ x1: 0, y1: 50, x2: 400, y2: 50 });
    expect(clipSegment(-10, -10, -5, -5, 400, 100)).toBe(null);
  });
});

describe('chart drawings: hit testing', () => {
  const candles = candlesFor('1h', 80);
  const { proj } = project('1h', candles);
  const a = { t: candles[40]!.openTime, p: 100 };
  const b = { t: candles[60]!.openTime, p: 108 };
  const trend = makeTrend(a, b, 'accent', 't1');
  const level = makeLevel(95, 'warning', 'l1');
  const ax = proj.timeToX(a.t);
  const ay = proj.priceToY(a.p);
  it('grabs anchors within 22 px, prefers handles over bodies', () => {
    expect(hitTest([trend, level], proj, { x: ax + 15, y: ay + 10 })).toEqual({ id: 't1', part: 'a' });
    expect(hitTest([trend], proj, { x: ax + 60, y: ay + 60 })).toBe(null);
  });
  it('hits the line body and a level with a 44 pt target', () => {
    const mx = (ax + proj.timeToX(b.t)) / 2;
    const my = (ay + proj.priceToY(b.p)) / 2;
    expect(hitTest([trend], proj, { x: mx, y: my + 10 })).toEqual({ id: 't1', part: 'body' });
    const ly = proj.priceToY(95);
    expect(hitTest([level], proj, { x: 50, y: ly - 21 })).toEqual({ id: 'l1', part: 'level' });
    expect(hitTest([level], proj, { x: 50, y: ly - 30 })).toBe(null);
  });
});

describe('chart drawings: drag and caps', () => {
  const candles = candlesFor('1h', 80);
  const bounds = anchorBounds(candles, '1h')!;
  const { proj } = project('1h', candles);
  const trend = makeTrend({ t: candles[40]!.openTime, p: 100 }, { t: candles[60]!.openTime, p: 108 }, 'accent', 't1');
  it('moves one anchor, the whole line, a level', () => {
    const to = anchorAt(proj, { x: 100, y: 60 }, bounds);
    const moved = dragDrawing(trend, 'b', trend.b, to, bounds) as typeof trend;
    expect(moved.b).toEqual(to);
    expect(moved.a).toEqual(trend.a);
    const dt = 3 * 3_600_000;
    const shifted = dragDrawing(trend, 'body', trend.a, { t: trend.a.t + dt, p: trend.a.p + 2 }, bounds) as typeof trend;
    expect(shifted.a.t - trend.a.t).toBe(dt);
    expect(shifted.b.p - trend.b.p).toBeCloseTo(2, 9);
    const lv = dragDrawing(makeLevel(90, 'accent', 'l'), 'level', { t: 0, p: 90 }, { t: 0, p: 97 }, bounds);
    expect(lv.kind === 'level' && lv.p).toBe(97);
  });
  it('clamps: never outside the data range, price stays positive', () => {
    const far = dragDrawing(trend, 'a', trend.a, { t: 0, p: -50 }, bounds) as typeof trend;
    expect(far.a.t).toBe(bounds.minT);
    expect(far.a.p > 0).toBe(true);
    expect(dragDrawing(trend, 'body', trend.a, { t: trend.a.t + 1e15, p: trend.a.p }, bounds)).toBe(trend);
  });
  it('caps the list per pair and removes by id', () => {
    let list: ReturnType<typeof makeLevel>[] = [];
    for (let i = 0; i < MAX_DRAWINGS_PER_PAIR + 5; i += 1) list = addDrawing(list, makeLevel(100 + i, 'accent', `x${i}`)).list as typeof list;
    expect(list.length).toBe(MAX_DRAWINGS_PER_PAIR);
    expect(addDrawing(list, makeLevel(1)).added).toBe(false);
    expect(removeDrawing(list, 'x0').length).toBe(MAX_DRAWINGS_PER_PAIR - 1);
  });
});

describe('chart drawings: stable across timeframes', () => {
  it('an anchor on a candle stays on that candle after the timeframe changes', () => {
    const start = 1_700_000_000_000 - (1_700_000_000_000 % INTERVAL_MS['4h']);
    const c1h = candlesFor('1h', 480, start);
    const c4h = candlesFor('4h', 120, start);
    const t = c4h[110]!.openTime; // also the open of a 1h candle
    for (const [interval, candles] of [['1h', c1h], ['4h', c4h]] as const) {
      const { layout, proj } = project(interval, candles.slice(-80));
      const x = proj.timeToX(t);
      const near = layout.boxes.reduce((best, b) => (Math.abs(b.x - x) < Math.abs(best.x - x) ? b : best));
      expect(Math.abs(near.candle.openTime - t) <= INTERVAL_MS[interval] / 2).toBe(true);
      expect(proj.xToTime(x)).toBeCloseTo(t, 3);
    }
  });
  it('stays attached when zoomed or scrolled (same time, new pixels)', () => {
    const candles = candlesFor('1h', 150);
    const t = candles[120]!.openTime;
    const l1 = layoutCandles(candles, W, H, { slot: 7, offset: 0 })!;
    const l2 = layoutCandles(candles, W, H, { slot: 14, offset: 10 })!;
    for (const l of [l1, l2]) {
      const p = makeProjection(l, '1h', W, H)!;
      const box = l.boxes.find((b) => b.candle.openTime === t);
      if (box !== undefined) expect(p.timeToX(t)).toBeCloseTo(box.x, 6);
    }
  });
});

describe('chart settings: persistence', () => {
  it('round-trips settings and drawings', () => {
    const s = setPairDrawings(defaultSettings(), 'BTCUSDT', [makeTrend({ t: 1_700_000_000_000, p: 100 }, { t: 1_700_003_600_000, p: 101.5 }, 'warning', 'a'), makeLevel(99, 'indicatorB', 'b')]);
    s.interval = '4h';
    s.indicators.rsi = true;
    s.params.rsiPeriod = 21;
    const { settings, recovered } = parseSettings(serializeSettings(s));
    expect(recovered).toBe(false);
    expect(settings).toEqual(s);
  });
  it('falls back safely on corrupted data', () => {
    expect(parseSettings(null)).toEqual({ settings: defaultSettings(), recovered: false });
    for (const raw of ['{oops', '[]', '"x"', '{"version":99}', '{"version":0}']) {
      const r = parseSettings(raw);
      expect(r.recovered).toBe(true);
      expect(r.settings).toEqual(defaultSettings());
    }
    const partial = parseSettings(JSON.stringify({ version: 1, interval: 'zz', indicators: { rsi: 'yes', bb: true }, params: { rsiPeriod: -3 }, drawings: { ETHUSDT: [{ id: 'q', kind: 'level', p: 'NaN' }, { id: 'ok', kind: 'level', p: 5, color: 'neon' }] } }));
    expect(partial.settings.interval).toBe('1h');
    expect(partial.settings.indicators.rsi).toBe(false);
    expect(partial.settings.indicators.bb).toBe(true);
    expect(partial.settings.params.rsiPeriod).toBe(14);
    expect(partial.settings.drawings.ETHUSDT).toEqual([{ id: 'ok', kind: 'level', p: 5, color: 'accent' }]);
  });
  it('caps drawings per pair when reading and writing', () => {
    const many = Array.from({ length: 80 }, (_, i) => makeLevel(10 + i, 'accent', `id${i}`));
    expect(setPairDrawings(defaultSettings(), 'BTCUSDT', many).drawings.BTCUSDT?.length).toBe(MAX_DRAWINGS_PER_PAIR);
    const raw = JSON.stringify({ version: 1, drawings: { BTCUSDT: many } });
    expect(parseSettings(raw).settings.drawings.BTCUSDT?.length).toBe(MAX_DRAWINGS_PER_PAIR);
  });
  it('storage wrapper: save/load and corrupt backup', async () => {
    const AsyncStorage = (await import('@react-native-async-storage/async-storage')).default;
    await AsyncStorage.clear();
    const s = setPairDrawings(defaultSettings(), 'SOLUSDT', [makeLevel(150, 'accent', 'z')]);
    await saveChartSettings(s);
    expect(await loadChartSettings()).toEqual(s);
    await AsyncStorage.setItem(CHART_SETTINGS_KEY, '{broken');
    expect(await loadChartSettings()).toEqual(defaultSettings());
    expect(await AsyncStorage.getItem(`${CHART_SETTINGS_KEY}.corrupt`)).toBe('{broken');
  });
});

describe('chart: wheel and indicator math', () => {
  it('plain wheel is left to the page; ctrl zooms; shift scrolls', () => {
    const v = { slot: 7, offset: 5 };
    expect(wheelToView(v, { deltaX: 0, deltaY: 100, ctrl: false, shift: false }, 200, W)).toBe(null);
    expect(wheelToView(v, { deltaX: 0, deltaY: -100, ctrl: true, shift: false }, 200, W)!.slot > 7).toBe(true);
    expect(wheelToView(v, { deltaX: 0, deltaY: 70, ctrl: false, shift: true }, 200, W)!.offset < 5).toBe(true);
  });
  const series = (closes: number[]): MarketCandle[] => closes.map((c, i) => ({ openTime: i * 1000, open: String(c), high: String(c), low: String(c), close: String(c), volume: '1' }));
  it('SMA/EMA on a known series', () => {
    const s = series([1, 2, 3, 4, 5, 6]);
    expect(movingAverage(s, 3, 'SMA')).toEqual([null, null, 2, 3, 4, 5]);
    const ema = movingAverage(s, 3, 'EMA');
    expect(ema[2]).toBe(2);
    expect(ema[3]).toBeCloseTo(3, 9);
    expect(ema[5]).toBeCloseTo(5, 9);
  });
  it('RSI: all gains = 100, all losses = 0, too short = null', () => {
    const up = rsiSeries(series(Array.from({ length: 20 }, (_, i) => i + 1)), 14);
    expect(up[13]).toBe(null);
    expect(up[14]).toBe(100);
    expect(rsiSeries(series(Array.from({ length: 20 }, (_, i) => 20 - i)), 14)[19]).toBe(0);
    expect(rsiSeries(series([1, 2, 3]), 14).every((v) => v === null)).toBe(true);
  });
  it('Bollinger on a constant series collapses to the price; honours custom period', () => {
    const b = bollingerBands(series(Array(10).fill(5)), 5, 2);
    expect(b.upper[3]).toBe(null);
    expect(b.upper[4]).toBe(5);
    expect(b.lower[9]).toBe(5);
  });
});
