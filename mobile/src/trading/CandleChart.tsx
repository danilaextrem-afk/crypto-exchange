import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { useEffect, useMemo, useRef, useState } from 'react';
import { PanResponder, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import type { GestureResponderEvent } from 'react-native';

import type { CandleInterval, MarketCandles } from '../api/contracts';
import { describeError } from '../api/client';
import { api } from '../api/runtime';
import { colors, numeric, radius, spacing, typography } from '../theme';
import { Chip, Pill, Segmented } from '../ui/kit';
import { tapHaptic } from '../ui/motion';
import { setMarketFocus } from '../ai/marketFocus';
import { ChartDrawingLayer, DrawingToolbar } from './ChartDrawingLayer';
import type { DrawMode } from './ChartDrawingLayer';
import { anchorBounds, MAX_DRAWINGS_PER_PAIR, makeProjection, recolorDrawing, removeDrawing } from './chartDrawings';
import type { Drawing, DrawingColorToken } from './chartDrawings';
import { DEFAULT_INDICATORS, DEFAULT_PARAMS, defaultSettings, setPairDrawings, wheelToView } from './chartSettings';
import type { ChartSettings } from './chartSettings';
import { loadChartSettings, saveChartSettings } from './chartSettingsStorage';
import type { CandleBox, ChartView } from './candleModel';
import { bollingerBands, rsiSegments, rsiSeries, boxAtX, candleChangePercent, candleTime, clampView, DEFAULT_VIEW, INDICATORS, indicatorSegments, intervalLabel, layoutCandles, movingAverage, panView, PRICE_SHARE, priceDigits, rangeChangePercent, zoomView } from './candleModel';
import { formatAge, formatDecimal } from './format';
import { IndicatorSettingsSheet } from './IndicatorSettingsSheet';
import { INTERVAL_MS, macdScale, macdSeries, paneSegments, sessionOf, stochasticSeries, vwapSeries } from './indicatorModel';
import type { Segment } from './indicatorModel';
import { useNow, useRemote } from './hooks';

const INTERVALS: readonly { value: CandleInterval; label: string }[] = [
  { value: '1m', label: '1м' },
  { value: '5m', label: '5м' },
  { value: '15m', label: '15м' },
  { value: '1h', label: '1ч' },
  { value: '4h', label: '4ч' },
  { value: '1d', label: '1д' },
  { value: '1w', label: '1н' },
];
/** Hold this long without moving to get the crosshair; moving earlier scrolls the history. */
const HOLD_MS = 220;
const MOVE_SLOP = 6;

type Gesture =
  | { kind: 'idle' }
  | { kind: 'pending'; x: number; timer: ReturnType<typeof setTimeout> }
  | { kind: 'crosshair' }
  | { kind: 'pan'; start: ChartView }
  | { kind: 'pinch'; start: ChartView; distance: number };

function touchDistance(event: GestureResponderEvent): number | null {
  const [a, b] = event.nativeEvent.touches;
  if (a === undefined || b === undefined) return null;
  return Math.hypot(a.pageX - b.pageX, a.pageY - b.pageY);
}
const REFRESH_MS = 30_000;
const CHART_HEIGHT = 240;
const AXIS_WIDTH = 64;
const GRID = 'rgba(244, 246, 242, 0.06)';
const CROSSHAIR = 'rgba(244, 246, 242, 0.45)';
/** Volume sits under the candles at a third of their strength: readable, never competing with price. */
const VOLUME_UP = 'rgba(59, 224, 161, 0.34)';
const VOLUME_DOWN = 'rgba(255, 95, 87, 0.34)';
/** Indicator colours: amber / violet / cyan — never the mint/coral of price direction. */
const INDICATOR_COLOR: Record<string, string> = { ma7: colors.indicatorA, ma25: colors.indicatorB, ema20: colors.indicatorC };

/**
 * Candlestick chart of the pair on the trading screen, Bybit-style: OHLC readout, price axis on the
 * right, volume under the candles, a line at the last price, crosshair under the finger.
 * Every visual element answers a question a trader has; nothing is decoration:
 *  - the price tag on the axis = where the market is now relative to the visible range;
 *  - colour shows direction, and the readout repeats it with ▲/▼ and a signed % (not colour alone);
 *  - the source line says these are exchange prices WITHOUT the VeltriX spread, and how old they are.
 */
export interface OrderLine {
  readonly id: string;
  readonly price: string;
  readonly side: 'BUY' | 'SELL';
}

const RSI_HEIGHT = 72;
const PANE_HEIGHT = 72;
const VWAP_COLOR = 'rgba(255, 255, 255, 0.75)';
const MACD_COLOR = colors.indicatorC;
const SIGNAL_COLOR = colors.indicatorA;
const STOCH_D_COLOR = colors.indicatorB;
const BB_COLOR = 'rgba(210, 245, 160, 0.55)';

export function CandleChart({ symbol, orderLines = [], height = CHART_HEIGHT, terminal = false, toolColumn = false, onFullscreen, onClose }: { symbol: string; orderLines?: readonly OrderLine[]; height?: number; /** Desktop terminal: intervals and indicators in a toolbar above the chart. */ terminal?: boolean; /** Phone (design v3): round tools in a column over the left edge of the chart. */ toolColumn?: boolean; /** Phase 11: opens the chart full screen. */ onFullscreen?: () => void; /** Phase 11: this chart IS the full-screen one — a close button instead. */ onClose?: () => void }) {
  const [interval, setPeriod] = useState<CandleInterval>('1h');
  const [indicatorsOn, setIndicatorsOn] = useState<Record<string, boolean>>({ ...DEFAULT_INDICATORS });
  const [params, setParams] = useState(DEFAULT_PARAMS);
  // Per-device settings (timeframe, indicators, drawings per pair): loaded once, saved after changes.
  const [allDrawings, setAllDrawings] = useState<ChartSettings['drawings']>({});
  const [settingsReady, setSettingsReady] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [drawOpen, setDrawOpen] = useState(false);
  const [drawMode, setDrawMode] = useState<DrawMode>('off');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [drawNote, setDrawNote] = useState<string | null>(null);
  const drawings: readonly Drawing[] = allDrawings[symbol] ?? [];
  const remote = useRemote<MarketCandles>(() => api.candles(symbol, interval), [symbol, interval], `${symbol}:${interval}`);
  const now = useNow();
  const [width, setWidth] = useState(0);
  const [active, setActive] = useState<CandleBox | null>(null);
  const [view, setView] = useState<ChartView>(DEFAULT_VIEW);

  useEffect(() => {
    let cancelled = false;
    void loadChartSettings().then((saved) => {
      if (cancelled) return;
      setPeriod(saved.interval);
      setIndicatorsOn({ ...saved.indicators });
      setParams(saved.params);
      setAllDrawings(saved.drawings);
      setSettingsReady(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  useEffect(() => {
    if (!settingsReady) return;
    const timer = setTimeout(() => {
      const base = defaultSettings();
      void saveChartSettings({ ...base, interval, indicators: { ...base.indicators, ...indicatorsOn }, params, drawings: allDrawings });
    }, 400);
    return () => clearTimeout(timer);
  }, [settingsReady, interval, indicatorsOn, params, allDrawings]);
  const setDrawings = (list: Drawing[]) => setAllDrawings((all) => setPairDrawings({ ...defaultSettings(), drawings: all }, symbol, list).drawings);

  // Refresh while the screen is open: the last candle is still forming.
  const reload = remote.reload;
  useEffect(() => {
    const timer = setInterval(() => void reload(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [reload]);

  const data = remote.data !== null && remote.data.symbol === symbol && remote.data.interval === interval ? remote.data : null;
  const plotWidth = Math.max(0, width - AXIS_WIDTH);
  const total = data?.candles.length ?? 0;
  const layout = useMemo(() => (data === null ? null : layoutCandles(data.candles, plotWidth, height, view)), [data, plotWidth, view, height]);
  // Drawings are projected from data coordinates onto the current layout; no candles = no projection = nothing drawn.
  const proj = useMemo(() => makeProjection(layout, interval, plotWidth, height), [layout, interval, plotWidth, height]);
  const bounds = useMemo(() => (data === null ? null : anchorBounds(data.candles, interval)), [data, interval]);
  // Indicators are computed on the whole series (history before the visible window counts), drawn on the visible part.
  const specs = useMemo(() => INDICATORS.map((i) => { const period = params[i.id as 'ma7' | 'ma25' | 'ema20'] ?? i.period; return { ...i, period, label: `${i.kind === 'EMA' ? 'EMA' : 'MA'} ${period}` }; }), [params]);
  const indicatorValues = useMemo(() => (data === null ? {} : Object.fromEntries(specs.map((i) => [i.id, movingAverage(data.candles, i.period, i.kind)]))), [data, specs]);
  // Phase 11: Bollinger bands on the price, RSI in its own pane under the chart.
  const bands = useMemo(() => (data === null ? null : bollingerBands(data.candles, params.bbPeriod, params.bbWidth)), [data, params.bbPeriod, params.bbWidth]);
  const rsiValues = useMemo(() => (data === null ? [] : rsiSeries(data.candles, params.rsiPeriod)), [data, params.rsiPeriod]);
  // MACD / Stochastic / VWAP: computed only while shown, on the whole series; never for a series of another pair/timeframe.
  const macd = useMemo(() => (data === null || indicatorsOn.macd !== true ? null : macdSeries(data.candles, params.macdFast, params.macdSlow, params.macdSignal)), [data, indicatorsOn.macd, params.macdFast, params.macdSlow, params.macdSignal]);
  const stoch = useMemo(() => (data === null || indicatorsOn.stoch !== true ? null : stochasticSeries(data.candles, params.stochK, params.stochSmooth, params.stochD)), [data, indicatorsOn.stoch, params.stochK, params.stochSmooth, params.stochD]);
  const vwap = useMemo(() => (data === null || indicatorsOn.vwap !== true ? null : vwapSeries(data.candles, INTERVAL_MS[data.interval] ?? 0)), [data, indicatorsOn.vwap]);
  const indicatorLines = useMemo(() => {
    if (layout === null) return [];
    const lines = specs.filter((i) => indicatorsOn[i.id]).map((i) => ({ id: i.id, color: INDICATOR_COLOR[i.id] ?? colors.textSecondary, segments: indicatorSegments(layout, indicatorValues[i.id] ?? [], height * PRICE_SHARE) }));
    if (indicatorsOn.bb === true && bands !== null) {
      lines.push({ id: 'bb-up', color: BB_COLOR, segments: indicatorSegments(layout, bands.upper, height * PRICE_SHARE) });
      lines.push({ id: 'bb-down', color: BB_COLOR, segments: indicatorSegments(layout, bands.lower, height * PRICE_SHARE) });
    }
    if (vwap !== null && data !== null) {
      // The line restarts every session: no segment joins the last candle of one day to the first of the next.
      const priceHeight = height * PRICE_SHARE;
      const candles = data.candles;
      const segments = paneSegments(layout, vwap, (v) => { const y = layout.y(v); return y >= 0 && y <= priceHeight ? y : null; }, (a, b) => sessionOf(candles[a]?.openTime ?? 0) === sessionOf(candles[b]?.openTime ?? 0));
      lines.push({ id: 'vwap', color: VWAP_COLOR, segments });
    }
    return lines;
  }, [layout, indicatorValues, indicatorsOn, height, bands, specs, vwap, data]);
  const macdPane = useMemo(() => {
    if (layout === null || macd === null) return null;
    const scale = macdScale(layout, macd);
    const y = (v: number) => (PANE_HEIGHT / 2) * (1 - v / scale);
    return { y, macd: paneSegments(layout, macd.macd, y), signal: paneSegments(layout, macd.signal, y), bars: layout.boxes.flatMap((b) => { const h = macd.histogram[b.index]; return h === null || h === undefined ? [] : [{ x: b.x, h }]; }) };
  }, [layout, macd]);
  const stochPane = useMemo(() => {
    if (layout === null || stoch === null) return null;
    const y = (v: number) => PANE_HEIGHT * (1 - v / 100);
    return { k: paneSegments(layout, stoch.k, y), d: paneSegments(layout, stoch.d, y) };
  }, [layout, stoch]);
  const rsiLine = useMemo(() => (layout === null || indicatorsOn.rsi !== true ? [] : rsiSegments(layout, rsiValues, RSI_HEIGHT)), [layout, rsiValues, indicatorsOn.rsi]);

  // Gestures, Bybit-style but interruptible: drag = scroll history, pinch = zoom, hold = crosshair.
  // Handlers read the latest values through a ref, so the responder is created once.
  const live = useRef({ layout, view, total, plotWidth, drawing: false });
  live.current = { layout, view, total, plotWidth, drawing: drawMode !== 'off' };
  const gesture = useRef<Gesture>({ kind: 'idle' });
  const responder = useMemo(() => {
    const end = () => {
      if (gesture.current.kind === 'pending') clearTimeout(gesture.current.timer);
      gesture.current = { kind: 'idle' };
      setActive(null);
    };
    const showAt = (x: number) => {
      const current = live.current.layout;
      if (current === null) return;
      const next = boxAtX(current, x);
      setActive((prev) => (prev?.index === next?.index ? prev : next));
    };
    const startHold = (x: number) => {
      const timer = setTimeout(() => {
        if (gesture.current.kind !== 'pending') return;
        gesture.current = { kind: 'crosshair' };
        tapHaptic(); // the moment the crosshair appears, not on release
        showAt(x);
      }, HOLD_MS);
      gesture.current = { kind: 'pending', x, timer };
    };
    // The chart lives inside a vertically scrolling screen. On a phone it does NOT take the touch at
    // once: a hold (crosshair), a horizontal drag (history) and a pinch (zoom) are the chart's, a
    // vertical drag belongs to the screen. (Before, every touch was the chart's and a swipe that began
    // on the chart did not scroll the page on Android.) On the web the pointer is a mouse: the chart
    // takes it on press, as before.
    const native = Platform.OS !== 'web';
    const pan = PanResponder.create({
      onStartShouldSetPanResponder: () => !native && !live.current.drawing,
      onMoveShouldSetPanResponder: (event, state) => {
        if (live.current.drawing) return false;
        if (!native) return true;
        if (gesture.current.kind === 'crosshair' || touchDistance(event) !== null) return true;
        return Math.abs(state.dx) > MOVE_SLOP && Math.abs(state.dx) > Math.abs(state.dy);
      },
      onPanResponderGrant: (event) => {
        const g = gesture.current;
        if (!native) {
          startHold(event.nativeEvent.locationX);
        } else if (g.kind === 'pending') {
          // Granted by a horizontal drag: it is a pan from here on.
          clearTimeout(g.timer);
          gesture.current = { kind: 'pan', start: live.current.view };
        }
      },
      onPanResponderMove: (event, state) => {
        const g = gesture.current;
        const distance = touchDistance(event);
        if (distance !== null && g.kind !== 'pinch') {
          if (g.kind === 'pending') clearTimeout(g.timer);
          setActive(null);
          gesture.current = { kind: 'pinch', start: live.current.view, distance };
          return;
        }
        if (g.kind === 'pinch') {
          if (distance !== null && g.distance > 0) setView(zoomView(g.start, distance / g.distance, live.current.total, live.current.plotWidth));
          return;
        }
        if (g.kind === 'pending' && (Math.abs(state.dx) > MOVE_SLOP || Math.abs(state.dy) > MOVE_SLOP)) {
          clearTimeout(g.timer);
          gesture.current = { kind: 'pan', start: live.current.view };
        }
        const now = gesture.current;
        if (now.kind === 'pan') setView(panView(now.start, state.dx, live.current.total, live.current.plotWidth));
        else if (now.kind === 'crosshair') showAt(event.nativeEvent.locationX);
      },
      onPanResponderRelease: end,
      onPanResponderTerminate: end,
      // A vertical scroll of the screen wins over the chart, unless the user is already panning or zooming.
      onPanResponderTerminationRequest: () => gesture.current.kind === 'idle' || gesture.current.kind === 'pending',
    });
    // Phone: the hold is timed from the first touch without owning it, so the page can still scroll.
    const touch = native
      ? {
          onTouchStart: (event: GestureResponderEvent) => {
            if (live.current.drawing) return;
            if (event.nativeEvent.touches.length === 1 && gesture.current.kind === 'idle') startHold(event.nativeEvent.locationX);
            else if (event.nativeEvent.touches.length > 1 && gesture.current.kind === 'pending') end();
          },
          onTouchEnd: (event: GestureResponderEvent) => {
            if (event.nativeEvent.touches.length === 0) end();
          },
          // The screen took the gesture (a vertical scroll): no crosshair after it.
          onTouchCancel: end,
        }
      : {};
    return { panHandlers: { ...pan.panHandlers, ...touch } };
  }, []);
  // Web: Ctrl/⌘+wheel (and trackpad pinch) zooms, Shift+wheel / sideways wheel scrolls; a plain wheel scrolls the page.
  const chartRef = useRef<unknown>(null);
  useEffect(() => {
    if (Platform.OS !== 'web') return undefined;
    const node = chartRef.current as unknown as HTMLElement | null;
    if (node === null || typeof node.addEventListener !== 'function') return undefined;
    const onWheel = (e: WheelEvent) => {
      const next = wheelToView(live.current.view, { deltaX: e.deltaX, deltaY: e.deltaY, ctrl: e.ctrlKey || e.metaKey, shift: e.shiftKey }, live.current.total, live.current.plotWidth);
      if (next === null) return;
      e.preventDefault();
      setView(next);
    };
    node.addEventListener('wheel', onWheel, { passive: false });
    return () => node.removeEventListener('wheel', onWheel);
  }, []);
  useEffect(() => {
    setActive(null);
    setSelectedId(null);
    setDrawNote(null);
    setView(DEFAULT_VIEW);
    // AI Assistant answers about the chart on the screen (Phase 9).
    setMarketFocus({ symbol, interval });
  }, [symbol, interval]);
  const zoom = (factor: number) => {
    tapHaptic();
    setView((v) => zoomView(v, factor, total, plotWidth));
  };
  const scrolledBack = clampView(view, total, plotWidth).offset > 0;

  const shownCandles = layout?.boxes.map((b) => b.candle) ?? [];
  const focus = active?.candle ?? shownCandles[shownCandles.length - 1] ?? null;
  const change = active !== null ? candleChangePercent(active.candle) : rangeChangePercent(shownCandles);
  const digits = focus === null ? 2 : priceDigits(Number(focus.close));
  const fmt = (value: number | string) => formatDecimal(typeof value === 'number' ? value.toFixed(digits) : value, digits, digits);
  const latestCandle = layout?.latest ?? null;
  const lastRising = latestCandle === null ? true : Number(latestCandle.close) >= Number(latestCandle.open);
  const age = data === null ? null : formatAge(Math.max(0, now - data.fetchedAt));
  const focusIndex = active?.index ?? (data === null ? -1 : data.candles.length - 1);
  const toggleDraw = () => {
    const open = !drawOpen;
    setDrawOpen(open);
    setDrawMode(open ? 'select' : 'off');
    setSelectedId(null);
    setDrawNote(null);
  };
  const selectedDrawing = drawings.find((d) => d.id === selectedId) ?? null;
  const toggle = (id: string) => setIndicatorsOn((on) => ({ ...on, [id]: !on[id] }));
  const indicatorBar = (
    <View style={styles.indicators} accessibilityLabel="Индикаторы">
      {INDICATORS.map((i) => {
        const value = indicatorValues[i.id]?.[focusIndex] ?? null;
        return (
          <Chip
            key={i.id}
            label={indicatorsOn[i.id] && value !== null ? `${i.label} ${fmt(value)}` : i.label}
            selected={indicatorsOn[i.id] === true}
            dot={INDICATOR_COLOR[i.id]}
            onPress={() => toggle(i.id)}
            accessibilityLabel={`${i.label}: ${indicatorsOn[i.id] ? 'показан, нажмите чтобы скрыть' : 'скрыт, нажмите чтобы показать'}`}
          />
        );
      })}
      <Chip label="Объём" selected={indicatorsOn.volume !== false} onPress={() => setIndicatorsOn((on) => ({ ...on, volume: on.volume === false }))} accessibilityLabel={`Объём: ${indicatorsOn.volume !== false ? 'показан, нажмите чтобы скрыть' : 'скрыт, нажмите чтобы показать'}`} />
      <Chip label={`BB ${params.bbPeriod}`} selected={indicatorsOn.bb === true} dot={BB_COLOR} onPress={() => toggle('bb')} accessibilityLabel={`Полосы Боллинджера ${params.bbPeriod}: ${indicatorsOn.bb ? 'показаны, нажмите чтобы скрыть' : 'скрыты, нажмите чтобы показать'}`} />
      <Chip label="VWAP" selected={indicatorsOn.vwap === true} dot={VWAP_COLOR} onPress={() => toggle('vwap')} accessibilityLabel={`VWAP: ${indicatorsOn.vwap ? 'показан, нажмите чтобы скрыть' : 'скрыт, нажмите чтобы показать'}`} />
      <Chip label={indicatorsOn.macd === true && macd?.histogram[focusIndex] != null ? `MACD ${(macd.macd[focusIndex] as number).toFixed(2)}` : 'MACD'} selected={indicatorsOn.macd === true} dot={MACD_COLOR} onPress={() => toggle('macd')} accessibilityLabel={`MACD: ${indicatorsOn.macd ? 'показан, нажмите чтобы скрыть' : 'скрыт, нажмите чтобы показать'}`} />
      <Chip label={indicatorsOn.stoch === true && stoch?.k[focusIndex] != null ? `Stoch ${(stoch.k[focusIndex] as number).toFixed(1)}` : 'Stoch'} selected={indicatorsOn.stoch === true} dot={STOCH_D_COLOR} onPress={() => toggle('stoch')} accessibilityLabel={`Стохастик: ${indicatorsOn.stoch ? 'показан, нажмите чтобы скрыть' : 'скрыт, нажмите чтобы показать'}`} />
      <Chip label="Настройки" onPress={() => setSettingsOpen(true)} accessibilityLabel="Настройки индикаторов: периоды и выбор" />
      <Chip label="Рисование" selected={drawOpen} onPress={() => toggleDraw()} accessibilityLabel={drawOpen ? 'Рисование: включено, нажмите чтобы выйти' : 'Рисование: линия тренда и уровни'} />
      <Chip label={indicatorsOn.rsi === true && rsiValues[focusIndex] != null ? `RSI ${params.rsiPeriod} ${(rsiValues[focusIndex] as number).toFixed(1)}` : 'RSI 14'} selected={indicatorsOn.rsi === true} dot={colors.accent} onPress={() => toggle('rsi')} accessibilityLabel={`RSI 14: ${indicatorsOn.rsi ? 'показан, нажмите чтобы скрыть' : 'скрыт, нажмите чтобы показать'}`} />
    </View>
  );
  const intervalBar = (
    <View style={styles.intervals} accessibilityRole="tablist" accessibilityLabel="Период свечи">
      {INTERVALS.map((option) => (
        <Chip key={option.value} label={option.label} selected={interval === option.value} onPress={() => setPeriod(option.value)} accessibilityLabel={`Период ${option.label}`} />
      ))}
    </View>
  );

  const summary =
    focus === null
      ? 'График свечей загружается'
      : `Свечи ${symbol}, период ${intervalLabel(interval)}. ${active !== null ? candleTime(active.candle.openTime, interval) : 'Последняя свеча'}: открытие ${fmt(focus.open)}, максимум ${fmt(focus.high)}, минимум ${fmt(focus.low)}, закрытие ${fmt(focus.close)}${change !== null ? `, изменение ${change > 0 ? '+' : ''}${change}%` : ''}.`;

  return (
    <View style={styles.wrap}>
      {terminal ? (
        <View style={styles.toolbar}>
          {intervalBar}
          <View style={styles.flex} />
          <ToolButton label="−" hint="Отдалить график" onPress={() => zoom(1 / 1.4)} small />
          <ToolButton label="+" hint="Приблизить график" onPress={() => zoom(1.4)} small />
          {scrolledBack ? <ToolButton label="К последним →" hint="Вернуться к последним свечам" onPress={() => setView((v) => ({ ...v, offset: 0 }))} wide small /> : null}
          {onFullscreen !== undefined ? <ToolButton label="⛶" hint="График на весь экран" onPress={onFullscreen} small /> : null}
          {onClose !== undefined ? <ToolButton label="✕" hint="Закрыть полноэкранный график" onPress={onClose} small /> : null}
        </View>
      ) : null}
      <View style={styles.readout} accessible accessibilityLabel={summary}>
        <Text style={[typography.mono, styles.time]}>{focus === null ? '—' : active !== null ? candleTime(active.candle.openTime, interval) : `${intervalLabel(interval)} · ${shownCandles.length} св.`}</Text>
        {focus !== null ? (
          <View style={styles.ohlc}>
            <Ohlc label="O" value={fmt(focus.open)} />
            <Ohlc label="H" value={fmt(focus.high)} />
            <Ohlc label="L" value={fmt(focus.low)} />
            <Ohlc label="C" value={fmt(focus.close)} />
            {change !== null ? (
              <Text style={[typography.mono, numeric, { color: change >= 0 ? colors.positive : colors.negative }]}>
                {change >= 0 ? '▲' : '▼'} {change > 0 ? '+' : ''}
                {change.toFixed(2).replace('.', ',')}%
              </Text>
            ) : null}
          </View>
        ) : null}
      </View>
      {toolColumn ? null : indicatorBar}

      <View ref={chartRef} style={[styles.chart, { height }]} onLayout={(e) => setWidth(e.nativeEvent.layout.width)} {...responder.panHandlers} accessibilityRole="image" accessibilityHint="Проведите, чтобы листать историю; сведите или разведите пальцы для масштаба; удерживайте, чтобы увидеть цены свечи">
        {layout === null ? (
          <View style={styles.placeholder}>
            {remote.error !== null && data === null ? (
              // The failure is shown where the chart should be, with the way out next to it.
              <View style={styles.failure}>
                <Text style={[typography.bodyStrong, styles.failureTitle]}>Свечи не загружены</Text>
                <Text style={[typography.caption, styles.muted]}>{describeError(remote.error)}</Text>
                <ToolButton label="Повторить" hint="Загрузить свечи ещё раз" onPress={() => void remote.reload()} wide />
              </View>
            ) : (
              <Text style={[typography.caption, styles.muted]}>{data !== null && data.candles.length < 2 ? 'Мало данных для графика' : 'Загружаем свечи…'}</Text>
            )}
          </View>
        ) : (
          <>
            {layout.grid.map((line) => (
              <View key={line.price} pointerEvents="none" style={[styles.gridRow, { top: line.y }]}>
                <View style={[styles.gridLine, { width: plotWidth }]} />
                <Text style={[styles.axisText, numeric]}>{fmt(line.price)}</Text>
              </View>
            ))}
            {layout.boxes.map((box) => {
              const tone = box.rising ? colors.positive : colors.negative;
              const dim = active !== null && active.index !== box.index;
              return (
                <View key={box.candle.openTime} pointerEvents="none" style={[StyleSheet.absoluteFill, dim && styles.dim]}>
                  <View style={[styles.abs, { left: box.x - 0.5, top: box.wickTop, width: 1, height: box.wickHeight, backgroundColor: tone }]} />
                  <View style={[styles.abs, { left: box.x - layout.bodyWidth / 2, top: box.bodyTop, width: layout.bodyWidth, height: box.bodyHeight, backgroundColor: tone, borderRadius: 1 }]} />
                  <View style={[styles.abs, { left: box.x - layout.bodyWidth / 2, bottom: 0, width: layout.bodyWidth, height: indicatorsOn.volume === false ? 0 : box.volumeHeight, backgroundColor: box.rising ? VOLUME_UP : VOLUME_DOWN }]} />
                </View>
              );
            })}
            {indicatorLines.map((line) =>
              line.segments.map((seg, i) => {
                const dx = seg.x2 - seg.x1;
                const dy = seg.y2 - seg.y1;
                const length = Math.hypot(dx, dy);
                return (
                  <View
                    key={`${line.id}-${i}`}
                    pointerEvents="none"
                    style={[styles.abs, { left: (seg.x1 + seg.x2) / 2 - length / 2, top: (seg.y1 + seg.y2) / 2 - 0.75, width: length, height: 1.5, backgroundColor: line.color, transform: [{ rotate: `${Math.atan2(dy, dx)}rad` }] }]}
                  />
                );
              }),
            )}
            {layout.lastY !== null && latestCandle !== null && layout.lastY >= 0 && layout.lastY <= height * 0.82 ? (
              <View pointerEvents="none" style={[styles.gridRow, { top: layout.lastY }]}>
                <View style={[styles.lastLine, { width: plotWidth, borderColor: lastRising ? colors.positive : colors.negative }]} />
                <View style={[styles.lastTag, { borderColor: lastRising ? colors.positive : colors.negative }]}>
                  <Text style={[styles.lastText, numeric]}>{fmt(latestCandle.close)}</Text>
                </View>
              </View>
            ) : null}
            {orderLines.map((line) => {
              // Open limit orders sit on the chart at their price: you see how far the market is from them.
              // An order outside the visible range is pinned to the edge with an arrow pointing to it.
              const value = Number(line.price);
              if (!Number.isFinite(value)) return null;
              const above = value > layout.max;
              const below = value < layout.min;
              const top = above ? 0 : below ? height * 0.82 - 16 : layout.y(value);
              const tone = line.side === 'BUY' ? colors.positive : colors.negative;
              return (
                <View key={line.id} pointerEvents="none" style={[styles.gridRow, { top }]}>
                  {above || below ? <View style={{ width: plotWidth }} /> : <View style={[styles.orderLine, { width: plotWidth, borderColor: tone }]} />}
                  <View style={[styles.orderTag, { backgroundColor: tone }]}>
                    <Text style={[styles.orderText, numeric]} numberOfLines={1}>
                      {above ? '↑ ' : below ? '↓ ' : ''}
                      {fmt(line.price)}
                    </Text>
                  </View>
                </View>
              );
            })}
            {active !== null ? (
              <>
                <View pointerEvents="none" style={[styles.abs, { left: active.x - 0.5, top: 0, bottom: 0, width: 1, backgroundColor: CROSSHAIR }]} />
                <View pointerEvents="none" style={[styles.gridRow, { top: layout.y(Number(active.candle.close)) }]}>
                  <View style={[styles.gridLine, { width: plotWidth, backgroundColor: CROSSHAIR }]} />
                  <View style={styles.crossTag}>
                    <Text style={[styles.lastText, numeric]}>{fmt(active.candle.close)}</Text>
                  </View>
                </View>
              </>
            ) : null}
          </>
        )}
        <ChartDrawingLayer
          // A new pair/timeframe remounts the layer: a draft or a drag begun on the previous pair can never land on this one.
          key={`${symbol}:${interval}`}
          proj={proj}
          bounds={bounds}
          drawings={drawings}
          mode={drawMode}
          selectedId={selectedId}
          axisWidth={AXIS_WIDTH}
          format={(p) => fmt(p)}
          onDrawingsChange={setDrawings}
          onSelect={(id) => {
            setSelectedId(id);
            setDrawNote(null);
          }}
          onModeChange={setDrawMode}
          onLimit={() => setDrawNote(`Достигнут предел: ${MAX_DRAWINGS_PER_PAIR} рисунков для пары. Удалите лишние.`)}
        />
        {toolColumn ? (
          <View style={styles.column} pointerEvents="box-none">
            <RoundTool
              icon="show-chart"
              active={INDICATORS.some((i) => indicatorsOn[i.id])}
              hint={INDICATORS.some((i) => indicatorsOn[i.id]) ? 'Скрыть индикаторы MA' : 'Показать индикаторы MA 7 и MA 25'}
              onPress={() => {
                const anyOn = INDICATORS.some((i) => indicatorsOn[i.id]);
                setIndicatorsOn((on) => (anyOn ? { ...on, ma7: false, ma25: false, ema20: false } : { ...on, ma7: true, ma25: true, ema20: false }));
              }}
            />
            <RoundTool icon="multiline-chart" active={indicatorsOn.rsi === true || indicatorsOn.bb === true} hint={indicatorsOn.rsi === true || indicatorsOn.bb === true ? 'Скрыть RSI и полосы Боллинджера' : 'Показать RSI 14 и полосы Боллинджера'} onPress={() => setIndicatorsOn((on) => (on.rsi === true || on.bb === true ? { ...on, rsi: false, bb: false } : { ...on, rsi: true, bb: true }))} />
            <RoundTool icon="tune" hint="Настройки индикаторов: MACD, Стохастик, VWAP, периоды" onPress={() => setSettingsOpen(true)} />
            <RoundTool icon="edit" active={drawOpen} hint={drawOpen ? 'Скрыть инструменты рисования' : 'Показать инструменты рисования'} onPress={() => toggleDraw()} />
            <RoundTool icon="add" hint="Приблизить график" onPress={() => zoom(1.4)} />
            <RoundTool icon="remove" hint="Отдалить график" onPress={() => zoom(1 / 1.4)} />
            {onFullscreen !== undefined ? <RoundTool icon="fullscreen" hint="График на весь экран" onPress={onFullscreen} /> : null}
            {onClose !== undefined ? <RoundTool icon="close" hint="Закрыть полноэкранный график" onPress={onClose} /> : null}
          </View>
        ) : null}
      </View>

      {drawOpen ? (
        <DrawingToolbar
          mode={drawMode}
          onMode={(m) => {
            setDrawMode(m);
            if (m === 'off') setDrawOpen(false);
            setDrawNote(null);
          }}
          selected={selectedDrawing}
          count={drawings.length}
          note={drawNote}
          onDelete={() => {
            if (selectedId !== null) setDrawings(removeDrawing(drawings, selectedId));
            setSelectedId(null);
          }}
          onClear={() => {
            setDrawings([]);
            setSelectedId(null);
          }}
          onColor={(token: DrawingColorToken) => selectedId !== null && setDrawings(recolorDrawing(drawings, selectedId, token))}
        />
      ) : null}
      {indicatorsOn.rsi === true && layout !== null ? (
        <View style={[styles.rsiPane, { height: RSI_HEIGHT }]} accessible accessibilityLabel={`RSI 14: ${rsiValues[focusIndex] != null ? (rsiValues[focusIndex] as number).toFixed(1) : 'нет данных'}. Выше 70 — зона перекупленности, ниже 30 — перепроданности по классическим порогам.`}>
          {[70, 50, 30].map((level) => (
            <View key={level} pointerEvents="none" style={[styles.gridRow, { top: RSI_HEIGHT * (1 - level / 100) }]}>
              <View style={[level === 50 ? styles.gridLine : styles.rsiGuide, { width: plotWidth }]} />
              <Text style={[styles.axisText, numeric]}>{level}</Text>
            </View>
          ))}
          {rsiLine.map((seg, i) => {
            const dx = seg.x2 - seg.x1;
            const dy = seg.y2 - seg.y1;
            const length = Math.hypot(dx, dy);
            return <View key={`rsi-${i}`} pointerEvents="none" style={[styles.abs, { left: (seg.x1 + seg.x2) / 2 - length / 2, top: (seg.y1 + seg.y2) / 2 - 0.75, width: length, height: 1.5, backgroundColor: colors.accent, transform: [{ rotate: `${Math.atan2(dy, dx)}rad` }] }]} />;
          })}
          <Text style={[typography.micro, styles.rsiLabel]}>RSI {params.rsiPeriod} {rsiValues[focusIndex] != null ? (rsiValues[focusIndex] as number).toFixed(1) : '—'}</Text>
        </View>
      ) : null}
      {macdPane !== null && layout !== null ? (
        <View style={[styles.rsiPane, { height: PANE_HEIGHT }]} accessible accessibilityLabel={`MACD ${params.macdFast}/${params.macdSlow}/${params.macdSignal}: ${macd?.macd[focusIndex] != null ? (macd.macd[focusIndex] as number).toFixed(digits) : 'нет данных'}`}>
          <View pointerEvents="none" style={[styles.gridRow, { top: PANE_HEIGHT / 2 }]}>
            <View style={[styles.gridLine, { width: plotWidth }]} />
          </View>
          {layout.boxes.map((b) => {
            const bar = macdPane.bars.find((p) => p.x === b.x);
            if (bar === undefined) return null;
            const h = Math.max(1, Math.abs(macdPane.y(0) - macdPane.y(bar.h)));
            return <View key={`mh-${b.candle.openTime}`} pointerEvents="none" style={[styles.abs, { left: b.x - layout.bodyWidth / 2, width: layout.bodyWidth, height: h, top: bar.h >= 0 ? macdPane.y(0) - h : macdPane.y(0), backgroundColor: bar.h >= 0 ? VOLUME_UP : VOLUME_DOWN }]} />;
          })}
          <PaneLines segments={macdPane.macd} color={MACD_COLOR} prefix="macd" />
          <PaneLines segments={macdPane.signal} color={SIGNAL_COLOR} prefix="sig" />
          <Text style={[typography.micro, styles.rsiLabel, { color: MACD_COLOR }]}>MACD {params.macdFast},{params.macdSlow},{params.macdSignal}</Text>
        </View>
      ) : null}
      {stochPane !== null && layout !== null ? (
        <View style={[styles.rsiPane, { height: PANE_HEIGHT }]} accessible accessibilityLabel={`Стохастик ${params.stochK},${params.stochSmooth},${params.stochD}: ${stoch?.k[focusIndex] != null ? (stoch.k[focusIndex] as number).toFixed(1) : 'нет данных'}`}>
          {[80, 50, 20].map((level) => (
            <View key={level} pointerEvents="none" style={[styles.gridRow, { top: PANE_HEIGHT * (1 - level / 100) }]}>
              <View style={[level === 50 ? styles.gridLine : styles.rsiGuide, { width: plotWidth }]} />
              <Text style={[styles.axisText, numeric]}>{level}</Text>
            </View>
          ))}
          <PaneLines segments={stochPane.k} color={colors.accent} prefix="k" />
          <PaneLines segments={stochPane.d} color={STOCH_D_COLOR} prefix="d" />
          <Text style={[typography.micro, styles.rsiLabel]}>Stoch {params.stochK},{params.stochSmooth},{params.stochD}</Text>
        </View>
      ) : null}
      <IndicatorSettingsSheet visible={settingsOpen} onClose={() => setSettingsOpen(false)} enabled={indicatorsOn} onToggle={(id) => (id === 'volume' ? setIndicatorsOn((on) => ({ ...on, volume: on.volume === false })) : toggle(id))} params={params} onParams={setParams} />
      {terminal ? null : (
        <>
          <View style={styles.footer}>
            <Segmented options={INTERVALS} value={interval} onChange={setPeriod} accessibilityLabel="Период свечи" />
          </View>
          {/* Gestures have button alternatives (HIG: don't make a gesture the only way). */}
          {toolColumn && !scrolledBack ? null : (
            <View style={styles.tools}>
              {toolColumn ? null : <ToolButton label="−" hint="Отдалить график" onPress={() => zoom(1 / 1.4)} />}
              {toolColumn ? null : <ToolButton label="+" hint="Приблизить график" onPress={() => zoom(1.4)} />}
              <View style={styles.flex} />
              {scrolledBack ? <ToolButton label="К последним →" hint="Вернуться к последним свечам" onPress={() => setView((v) => ({ ...v, offset: 0 }))} wide /> : null}
            </View>
          )}
        </>
      )}
      {data !== null ? (
        <View style={styles.source}>
          <Text style={[typography.caption, styles.muted, styles.flex]}>
            {data.source === 'simulated' ? 'Имитация Bybit' : 'Bybit'} · цены биржи без спреда VeltriX · {age}
          </Text>
          {data.stale ? <Pill label="Копия" tone="warning" /> : null}
        </View>
      ) : null}
    </View>
  );
}

function PaneLines({ segments, color, prefix }: { segments: readonly Segment[]; color: string; prefix: string }) {
  return (
    <>
      {segments.map((seg, i) => {
        const dx = seg.x2 - seg.x1;
        const dy = seg.y2 - seg.y1;
        const length = Math.hypot(dx, dy);
        return <View key={`${prefix}-${i}`} pointerEvents="none" style={[styles.abs, { left: (seg.x1 + seg.x2) / 2 - length / 2, top: (seg.y1 + seg.y2) / 2 - 0.75, width: length, height: 1.5, backgroundColor: color, transform: [{ rotate: `${Math.atan2(dy, dx)}rad` }] }]} />;
      })}
    </>
  );
}

function ToolButton({ label, hint, onPress, wide = false, small = false }: { label: string; hint: string; onPress: () => void; wide?: boolean; small?: boolean }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={hint} onPress={onPress} hitSlop={small ? 6 : undefined} style={({ pressed }) => [styles.tool, small && styles.toolSmall, wide && styles.toolWide, pressed && styles.toolPressed]}>
      <Text style={[typography.bodyStrong, styles.toolText]}>{label}</Text>
    </Pressable>
  );
}

/** Round tool over the chart (phone): lime when its mode is on. */
function RoundTool({ icon, hint, onPress, active = false }: { icon: keyof typeof MaterialIcons.glyphMap; hint: string; onPress: () => void; active?: boolean }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={hint} accessibilityState={{ selected: active }} onPress={onPress} hitSlop={4} style={({ pressed }) => [styles.round, active && styles.roundActive, pressed && styles.toolPressed]}>
      <MaterialIcons name={icon} size={20} color={active ? colors.onSheet : colors.textSecondary} />
    </Pressable>
  );
}

function Ohlc({ label, value }: { label: string; value: string }) {
  return (
    <Text style={[typography.mono, numeric, styles.ohlcValue]}>
      <Text style={styles.ohlcLabel}>{label} </Text>
      {value}
    </Text>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: spacing.sm },
  flex: { flex: 1 },
  readout: { gap: spacing.xxs, minHeight: 40 },
  time: { color: colors.textTertiary },
  ohlc: { flexDirection: 'row', flexWrap: 'wrap', columnGap: spacing.md, rowGap: spacing.xxs },
  ohlcLabel: { color: colors.textTertiary },
  ohlcValue: { color: colors.textPrimary },
  chart: { overflow: 'hidden', borderRadius: radius.sm, backgroundColor: colors.backgroundDeep },
  placeholder: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  abs: { position: 'absolute' },
  dim: { opacity: 0.45 },
  gridRow: { position: 'absolute', left: 0, right: 0, height: 0, flexDirection: 'row', alignItems: 'center' },
  gridLine: { height: StyleSheet.hairlineWidth, backgroundColor: GRID },
  axisText: { ...typography.caption, fontSize: 11, lineHeight: 14, color: colors.textTertiary, width: AXIS_WIDTH, paddingLeft: spacing.xs },
  lastLine: { height: 0, borderTopWidth: 1, borderStyle: 'dashed', opacity: 0.7 },
  rsiPane: { overflow: 'hidden', borderRadius: radius.sm, backgroundColor: colors.backgroundDeep },
  rsiGuide: { height: 0, borderTopWidth: 1, borderStyle: 'dotted', borderColor: colors.borderStrong },
  rsiLabel: { position: 'absolute', left: spacing.sm, top: 4, color: colors.accent },
  lastTag: { width: AXIS_WIDTH, paddingHorizontal: spacing.xs, paddingVertical: 1, borderWidth: 1, borderRadius: 4, backgroundColor: colors.surfaceHigh },
  crossTag: { width: AXIS_WIDTH, paddingHorizontal: spacing.xs, paddingVertical: 1, borderRadius: 4, backgroundColor: colors.borderStrong },
  orderLine: { height: 0, borderTopWidth: 1, borderStyle: 'dotted', opacity: 0.9 },
  orderTag: { width: AXIS_WIDTH, paddingHorizontal: spacing.xs, paddingVertical: 1, borderRadius: 4 },
  orderText: { fontSize: 11, lineHeight: 14, fontWeight: '700', color: colors.textOnAccent },
  lastText: { fontSize: 11, lineHeight: 14, fontWeight: '700', color: colors.textPrimary },
  footer: { marginTop: spacing.xs },
  failure: { alignItems: 'center', gap: spacing.sm, padding: spacing.lg },
  failureTitle: { color: colors.textPrimary },
  tools: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  tool: { minWidth: 44, minHeight: 44, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, alignItems: 'center', justifyContent: 'center' },
  toolWide: { paddingHorizontal: spacing.md },
  column: { position: 'absolute', left: spacing.sm, top: spacing.sm, gap: spacing.sm },
  round: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(37, 43, 43, 0.92)' },
  roundActive: { backgroundColor: colors.sheet },
  toolSmall: { minWidth: 32, minHeight: 32, borderRadius: radius.pill, borderColor: colors.hairlineStrong },
  toolbar: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, flexWrap: 'wrap' },
  intervals: { flexDirection: 'row', gap: spacing.xs, flexWrap: 'wrap' },
  indicators: { flexDirection: 'row', gap: spacing.xs, flexWrap: 'wrap' },
  toolPressed: { backgroundColor: colors.surfaceHigh, transform: [{ scale: 0.97 }] },
  toolText: { color: colors.textPrimary },
  source: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  muted: { color: colors.textSecondary },
});
