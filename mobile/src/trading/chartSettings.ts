import type { CandleInterval } from '../api/contracts';
import type { Drawing, DrawingColorToken } from './chartDrawings';
import { DEFAULT_DRAWING_COLOR, DRAWING_COLOR_TOKENS, MAX_DRAWINGS_PER_PAIR } from './chartDrawings';
import type { ChartView } from './candleModel';
import { clampView } from './candleModel';

/**
 * Per-device chart settings: timeframe, enabled indicators with their parameters, drawings per pair.
 * Pure (de)serialisation with a versioned schema; anything unreadable falls back to defaults field
 * by field, so one bad value never throws away the rest and never crashes the chart.
 */
/** v2 adds MACD / Stochastic / VWAP flags and parameters; v1 data is migrated field by field. */
export const CHART_SETTINGS_VERSION = 2;
export const CHART_SETTINGS_KEY = 'veltrix.chart.settings.v1';
export const MAX_PAIRS = 100;

export const INTERVAL_VALUES: readonly CandleInterval[] = ['1m', '5m', '15m', '1h', '4h', '1d', '1w'];

export interface IndicatorFlags {
  ma7: boolean;
  ma25: boolean;
  ema20: boolean;
  bb: boolean;
  rsi: boolean;
  volume: boolean;
  macd: boolean;
  stoch: boolean;
  vwap: boolean;
}
export interface IndicatorParams {
  ma7: number;
  ma25: number;
  ema20: number;
  rsiPeriod: number;
  bbPeriod: number;
  bbWidth: number;
  macdFast: number;
  macdSlow: number;
  macdSignal: number;
  stochK: number;
  stochSmooth: number;
  stochD: number;
}
export interface ChartSettings {
  version: typeof CHART_SETTINGS_VERSION;
  interval: CandleInterval;
  indicators: IndicatorFlags;
  params: IndicatorParams;
  drawings: Record<string, Drawing[]>;
}

export const DEFAULT_PARAMS: IndicatorParams = { ma7: 7, ma25: 25, ema20: 20, rsiPeriod: 14, bbPeriod: 20, bbWidth: 2, macdFast: 12, macdSlow: 26, macdSignal: 9, stochK: 14, stochSmooth: 3, stochD: 3 };
export const DEFAULT_INDICATORS: IndicatorFlags = { ma7: true, ma25: true, ema20: false, bb: false, rsi: false, volume: true, macd: false, stoch: false, vwap: false };

export function defaultSettings(): ChartSettings {
  return { version: CHART_SETTINGS_VERSION, interval: '1h', indicators: { ...DEFAULT_INDICATORS }, params: { ...DEFAULT_PARAMS }, drawings: {} };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function intIn(v: unknown, min: number, max: number, fallback: number): number {
  return isNum(v) && Number.isInteger(v) && v >= min && v <= max ? v : fallback;
}

function parseAnchor(v: unknown): { t: number; p: number } | null {
  if (!isObject(v) || !isNum(v.t) || !isNum(v.p) || v.t <= 0 || v.p <= 0) return null;
  return { t: v.t, p: v.p };
}

export function parseDrawing(v: unknown): Drawing | null {
  if (!isObject(v) || typeof v.id !== 'string' || v.id.length === 0 || v.id.length > 64) return null;
  const color: DrawingColorToken = (DRAWING_COLOR_TOKENS as readonly unknown[]).includes(v.color) ? (v.color as DrawingColorToken) : DEFAULT_DRAWING_COLOR;
  if (v.kind === 'level') return isNum(v.p) && v.p > 0 ? { id: v.id, kind: 'level', p: v.p, color } : null;
  if (v.kind === 'trend') {
    const a = parseAnchor(v.a);
    const b = parseAnchor(v.b);
    return a !== null && b !== null ? { id: v.id, kind: 'trend', a, b, color } : null;
  }
  return null;
}

/** Applies the cap to a list (drops the extras at the end). */
export function capDrawings(list: readonly Drawing[], cap = MAX_DRAWINGS_PER_PAIR): Drawing[] {
  return list.slice(0, cap);
}

/** Allowed range of every editable parameter (integers unless `step` is fractional). */
export interface ParamSpec {
  readonly key: keyof IndicatorParams;
  readonly label: string;
  readonly min: number;
  readonly max: number;
  readonly integer: boolean;
}
export const PARAM_SPECS: readonly ParamSpec[] = [
  { key: 'ma7', label: 'MA 1: период', min: 2, max: 200, integer: true },
  { key: 'ma25', label: 'MA 2: период', min: 2, max: 200, integer: true },
  { key: 'ema20', label: 'EMA: период', min: 2, max: 200, integer: true },
  { key: 'bbPeriod', label: 'Боллинджер: период', min: 2, max: 100, integer: true },
  { key: 'bbWidth', label: 'Боллинджер: ширина σ', min: 0.5, max: 4, integer: false },
  { key: 'rsiPeriod', label: 'RSI: период', min: 2, max: 100, integer: true },
  { key: 'macdFast', label: 'MACD: быстрая', min: 2, max: 100, integer: true },
  { key: 'macdSlow', label: 'MACD: медленная', min: 3, max: 200, integer: true },
  { key: 'macdSignal', label: 'MACD: сигнал', min: 2, max: 100, integer: true },
  { key: 'stochK', label: 'Stoch: период %K', min: 2, max: 100, integer: true },
  { key: 'stochSmooth', label: 'Stoch: сглаживание %K', min: 1, max: 20, integer: true },
  { key: 'stochD', label: 'Stoch: период %D', min: 1, max: 20, integer: true },
];

/** MACD needs fast < slow; an impossible pair falls back to the defaults together. */
export function normalizeParams(params: IndicatorParams): IndicatorParams {
  return params.macdFast < params.macdSlow ? params : { ...params, macdFast: DEFAULT_PARAMS.macdFast, macdSlow: DEFAULT_PARAMS.macdSlow };
}

export type ParamEdit = { ok: true; params: IndicatorParams } | { ok: false; message: string };

/** Validates the text typed into a parameter field and returns the new parameters, or a reason it was refused. */
export function editParam(params: IndicatorParams, key: keyof IndicatorParams, text: string): ParamEdit {
  const spec = PARAM_SPECS.find((p) => p.key === key);
  if (spec === undefined) return { ok: false, message: 'Неизвестный параметр' };
  const normalized = text.trim().replace(',', '.');
  if (!/^\d+(\.\d+)?$/.test(normalized)) return { ok: false, message: 'Введите число' };
  const value = Number(normalized);
  if (spec.integer && !Number.isInteger(value)) return { ok: false, message: 'Нужно целое число' };
  if (!(value >= spec.min && value <= spec.max)) return { ok: false, message: `От ${spec.min} до ${spec.max}` };
  const next = { ...params, [key]: value };
  if (next.macdFast >= next.macdSlow) return { ok: false, message: 'Быстрая MACD должна быть меньше медленной' };
  return { ok: true, params: next };
}

export interface ParseResult {
  settings: ChartSettings;
  /** true = the stored text was unreadable / of an unknown version and defaults were used. */
  recovered: boolean;
}

/** Reads a stored string. Never throws. `null` (nothing stored) is not an error. */
export function parseSettings(raw: string | null): ParseResult {
  const defaults = defaultSettings();
  if (raw === null) return { settings: defaults, recovered: false };
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { settings: defaults, recovered: true };
  }
  // v1 is migrated (missing fields take defaults); a future/unknown version is not guessed at (older app after a downgrade).
  if (!isObject(data) || (data.version !== CHART_SETTINGS_VERSION && data.version !== 1)) return { settings: defaults, recovered: true };
  const settings = defaultSettings();
  if ((INTERVAL_VALUES as readonly unknown[]).includes(data.interval)) settings.interval = data.interval as CandleInterval;
  if (isObject(data.indicators)) {
    for (const key of Object.keys(DEFAULT_INDICATORS) as (keyof IndicatorFlags)[]) {
      const value = data.indicators[key];
      if (typeof value === 'boolean') settings.indicators[key] = value;
    }
  }
  if (isObject(data.params)) {
    const p = data.params;
    settings.params = {
      ma7: intIn(p.ma7, 2, 200, DEFAULT_PARAMS.ma7),
      ma25: intIn(p.ma25, 2, 200, DEFAULT_PARAMS.ma25),
      ema20: intIn(p.ema20, 2, 200, DEFAULT_PARAMS.ema20),
      rsiPeriod: intIn(p.rsiPeriod, 2, 100, DEFAULT_PARAMS.rsiPeriod),
      bbPeriod: intIn(p.bbPeriod, 2, 100, DEFAULT_PARAMS.bbPeriod),
      bbWidth: isNum(p.bbWidth) && p.bbWidth >= 0.5 && p.bbWidth <= 4 ? p.bbWidth : DEFAULT_PARAMS.bbWidth,
      macdFast: intIn(p.macdFast, 2, 100, DEFAULT_PARAMS.macdFast),
      macdSlow: intIn(p.macdSlow, 3, 200, DEFAULT_PARAMS.macdSlow),
      macdSignal: intIn(p.macdSignal, 2, 100, DEFAULT_PARAMS.macdSignal),
      stochK: intIn(p.stochK, 2, 100, DEFAULT_PARAMS.stochK),
      stochSmooth: intIn(p.stochSmooth, 1, 20, DEFAULT_PARAMS.stochSmooth),
      stochD: intIn(p.stochD, 1, 20, DEFAULT_PARAMS.stochD),
    };
    settings.params = normalizeParams(settings.params);
  }
  let recovered = false;
  if (isObject(data.drawings)) {
    let pairs = 0;
    for (const [symbol, list] of Object.entries(data.drawings)) {
      if (pairs >= MAX_PAIRS) break;
      if (symbol.length === 0 || symbol.length > 32 || !Array.isArray(list)) {
        recovered = true;
        continue;
      }
      const seen = new Set<string>();
      const valid: Drawing[] = [];
      for (const item of list) {
        const d = parseDrawing(item);
        if (d === null || seen.has(d.id)) {
          recovered = true;
          continue;
        }
        seen.add(d.id);
        valid.push(d);
      }
      const capped = capDrawings(valid);
      if (capped.length > 0) {
        settings.drawings[symbol] = capped;
        pairs += 1;
      }
    }
  }
  return { settings, recovered };
}

/** Text to store. Applies the caps so storage cannot grow without bound. */
export function serializeSettings(settings: ChartSettings): string {
  const drawings: Record<string, Drawing[]> = {};
  let pairs = 0;
  for (const [symbol, list] of Object.entries(settings.drawings)) {
    if (list.length === 0) continue;
    if (pairs >= MAX_PAIRS) break;
    drawings[symbol] = capDrawings(list);
    pairs += 1;
  }
  return JSON.stringify({ ...settings, version: CHART_SETTINGS_VERSION, drawings });
}

export function setPairDrawings(settings: ChartSettings, symbol: string, list: readonly Drawing[]): ChartSettings {
  const drawings = { ...settings.drawings };
  if (list.length === 0) delete drawings[symbol];
  else drawings[symbol] = capDrawings(list);
  return { ...settings, drawings };
}

/** Wheel/trackpad on the web: Ctrl/⌘+wheel (also a trackpad pinch) zooms, Shift+wheel or sideways wheel scrolls; a plain wheel is left to the page. */
export interface WheelInput {
  readonly deltaX: number;
  readonly deltaY: number;
  readonly ctrl: boolean;
  readonly shift: boolean;
}
export function wheelToView(view: ChartView, wheel: WheelInput, total: number, width: number): ChartView | null {
  if (wheel.ctrl) {
    const factor = Math.exp(-wheel.deltaY * 0.01);
    return clampView({ slot: view.slot * factor, offset: view.offset }, total, width);
  }
  const horizontal = wheel.shift ? wheel.deltaY || wheel.deltaX : Math.abs(wheel.deltaX) > Math.abs(wheel.deltaY) ? wheel.deltaX : 0;
  if (horizontal === 0) return null;
  // Scrolling right (positive) moves towards newer candles: offset shrinks.
  return clampView({ slot: view.slot, offset: view.offset - horizontal / view.slot }, total, width);
}
