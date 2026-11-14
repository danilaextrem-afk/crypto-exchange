import type { MarketCandle } from '../../api/contracts';
import { macdSeries, paneSegments, sessionOf, stochasticSeries, vwapSeries } from '../indicatorModel';
import { layoutCandles } from '../candleModel';

const H = 3_600_000;
const mk = (i: number, close: number, high = close, low = close, volume = 1, t = i * H): MarketCandle => ({ openTime: t, open: String(close), high: String(high), low: String(low), close: String(close), volume: String(volume) });
const near = (a: number | null | undefined, b: number) => {
  expect(a === null || a === undefined).toBe(false);
  expect(Math.abs((a as number) - b) < 1e-9).toBe(true);
};

describe('MACD', () => {
  it('hand-computed with small periods (2,3,2) on closes 1..6', () => {
    // closes 1,2,3,4,5,6. EMA2: seed 1.5@1, k=2/3: 2.5@... ; EMA3: seed 2@2, k=0.5
    // EMA2: i1=1.5, i2=3*2/3+1.5/3=2.5, i3=3.5, i4=4.5, i5=5.5
    // EMA3: i2=2, i3=4*.5+2*.5=3, i4=4, i5=5
    // MACD: i2=0.5, i3=0.5, i4=0.5, i5=0.5 ; signal(2): seed avg(i2,i3)=0.5@i3, then 0.5
    const candles = [1, 2, 3, 4, 5, 6].map((c, i) => mk(i, c));
    const r = macdSeries(candles, 2, 3, 2);
    expect(r.macd.slice(0, 2)).toEqual([null, null]);
    for (const i of [2, 3, 4, 5]) near(r.macd[i], 0.5);
    expect(r.signal.slice(0, 3)).toEqual([null, null, null]);
    for (const i of [3, 4, 5]) near(r.signal[i], 0.5);
    for (const i of [3, 4, 5]) near(r.histogram[i], 0);
    expect(r.histogram[2]).toBe(null);
  });
  it('default 12/26/9: first MACD at index 25, first signal at 33; nothing before', () => {
    const candles = Array.from({ length: 60 }, (_, i) => mk(i, 100 + Math.sin(i) * 5 + i * 0.3));
    const r = macdSeries(candles);
    expect(r.macd.findIndex((v) => v !== null)).toBe(25);
    expect(r.signal.findIndex((v) => v !== null)).toBe(33);
    expect(r.histogram.findIndex((v) => v !== null)).toBe(33);
    near(r.histogram[40], (r.macd[40] as number) - (r.signal[40] as number));
  });
  it('too little data or bad periods: all null', () => {
    expect(macdSeries([1, 2, 3].map((c, i) => mk(i, c))).macd.every((v) => v === null)).toBe(true);
    expect(macdSeries([], 12, 26, 9).macd).toEqual([]);
    expect(macdSeries([1, 2, 3, 4, 5, 6].map((c, i) => mk(i, c)), 5, 3, 2).macd.every((v) => v === null)).toBe(true);
    expect(macdSeries([1, 2, Number.NaN, 4, 5, 6].map((c, i) => mk(i, c)), 2, 3, 2).macd.every((v) => v === null)).toBe(true);
  });
});

describe('Stochastic', () => {
  it('hand-computed (3,2,2)', () => {
    // highs/lows/closes
    const rows = [
      [10, 8, 9],
      [12, 9, 11],
      [11, 7, 8], // i2: HH12 LL7 -> (8-7)/5=20
      [13, 8, 12], // i3: HH13 LL7 -> (12-7)/6=83.333
      [14, 10, 10], // i4: HH14 LL7?? window i2..i4: HH14 LL7 -> (10-7)/7=42.857
    ];
    const candles = rows.map(([h, l, c], i) => mk(i, c as number, h, l));
    const r = stochasticSeries(candles, 3, 2, 2);
    // raw: i2=20, i3=83.3333, i4=42.857142857
    near(r.k[3], (20 + 250 / 3) / 2);
    near(r.k[4], (250 / 3 + 300 / 7) / 2);
    expect(r.k.slice(0, 3)).toEqual([null, null, null]);
    expect(r.d.slice(0, 4)).toEqual([null, null, null, null]);
    near(r.d[4], ((20 + 250 / 3) / 2 + (250 / 3 + 300 / 7) / 2) / 2);
  });
  it('default 14/3/3 warm-up: %K at 15, %D at 17; flat market = 50; values stay within 0..100', () => {
    const candles = Array.from({ length: 40 }, (_, i) => mk(i, 100 + Math.sin(i / 2) * 10, 100 + Math.sin(i / 2) * 10 + 2, 100 + Math.sin(i / 2) * 10 - 2));
    const r = stochasticSeries(candles);
    expect(r.k.findIndex((v) => v !== null)).toBe(15);
    expect(r.d.findIndex((v) => v !== null)).toBe(17);
    expect([...r.k, ...r.d].every((v) => v === null || (v >= 0 && v <= 100))).toBe(true);
    const flat = stochasticSeries(Array.from({ length: 20 }, (_, i) => mk(i, 5)));
    near(flat.k[19], 50);
    expect(stochasticSeries([]).k).toEqual([]);
  });
});

describe('VWAP', () => {
  it('cumulative typical price x volume, restarting every UTC day', () => {
    const DAY = 24 * H;
    const c = [
      mk(0, 10, 12, 8, 2, DAY - 2 * H), // typical 10, session d0
      mk(1, 20, 20, 20, 2, DAY - H), // typical 20, d0 -> (20+40)/4=15
      mk(2, 30, 30, 30, 1, DAY), // new session: 30
      mk(3, 30, 30, 30, 0, DAY + H), // zero volume adds nothing: stays 30
      mk(4, 10, 10, 10, 3, DAY + 2 * H), // (30+30)/(1+3)=15
    ];
    const v = vwapSeries(c, H);
    near(v[0], 10);
    near(v[1], 15);
    near(v[2], 30);
    near(v[3], 30);
    near(v[4], 15);
    expect(sessionOf(DAY - H)).toBe(0);
    expect(sessionOf(DAY)).toBe(1);
  });
  it('null while a session has no volume; nothing for daily/weekly candles; empty input', () => {
    const v = vwapSeries([mk(0, 10, 10, 10, 0), mk(1, 10, 10, 10, 5)], H);
    expect(v[0]).toBe(null);
    near(v[1], 10);
    expect(vwapSeries([mk(0, 10, 10, 10, 5)], 24 * H).every((x) => x === null)).toBe(true);
    expect(vwapSeries([], H)).toEqual([]);
  });
});

describe('paneSegments', () => {
  it('draws only between defined neighbours of the same group', () => {
    const candles = [1, 2, 3, 4].map((c, i) => mk(i, c, c + 1, c - 1));
    const layout = layoutCandles(candles, 400, 200);
    if (layout === null) throw new Error('layout');
    const values = [null, 5, 6, 7];
    expect(paneSegments(layout, values, (v) => v).length).toBe(2);
    expect(paneSegments(layout, values, (v) => v, (a) => a !== 2).length).toBe(1);
    expect(paneSegments(layout, [null, null, null, null], (v) => v).length).toBe(0);
  });
});
