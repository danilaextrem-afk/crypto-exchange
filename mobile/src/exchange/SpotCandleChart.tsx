import { useEffect, useMemo, useState } from 'react';
import { Pressable, Text, View, StyleSheet } from 'react-native';
import { api } from '../api/runtime';
import { spotMarketAnalytics } from '../api/spotMarketAnalytics';
import { SPOT_CANDLE_INTERVALS, SPOT_CANDLE_LIMIT, spotCandleSlot } from '../api/spotCandles';
import type { SpotCandle, SpotCandleInterval, SpotCandleWindow } from '../api/spotCandles';
import type { IndependentSpotMarket } from '../api/independentSpot';
import { Button, LoadingState } from '../components';
import { colors, radius, sizes, spacing, typography } from '../theme';
import { spotChartPriceAxis, spotChartTimeAxis } from './spotChartAxes';

const labels: Record<SpotCandleInterval, string> = {
  '1m': '24 минуты', '5m': '2 часа', '15m': '6 часов', '1h': '24 часа',
  '4h': '4 дня', '1d': '24 дня', '1w': '24 недели',
};
const height = 120;
const plotInset = spacing.md;
const axisLabelHeight = typography.caption.lineHeight;
type Overlay = 'none' | 'sma7' | 'sma14';
const overlays: readonly Overlay[] = ['none', 'sma7', 'sma14'];
const overlayLabels: Record<Overlay, string> = { none: 'Без SMA', sma7: 'SMA 7', sma14: 'SMA 14' };
function stamp(time: number) {
  return new Date(time).toISOString().slice(0, 16).replace('T', ' ');
}
function describe(c: SpotCandle, market: IndependentSpotMarket) {
  return `${stamp(c.openTime)} UTC · Открытие ${c.open} · Максимум ${c.high} · Минимум ${c.low} · Закрытие ${c.close} ${market.quote} · Объём ${c.volume} ${market.base}`;
}

function Bars({ data, market, overlay }: { data: SpotCandleWindow; market: IndependentSpotMarket; overlay: Overlay }) {
  const [selected, setSelected] = useState<number | null>(null);
  const analytics = useMemo(() => spotMarketAnalytics(data)!, [data]);
  const values = data.candles.flatMap(c => [c.open, c.high, c.low, c.close]);
  if (overlay !== 'none') for (const point of analytics.points) {
    const avg = point[overlay];
    if (avg !== null) values.push(avg);
  }
  const { units, y, ticks } = spotChartPriceAxis(values, height);
  const longestLabel = Math.max(...ticks.map(tick => tick.label.length));
  const labelWidth = Math.ceil(longestLabel * typography.caption.fontSize * 0.63);
  const axisGutter = {
    width: Math.min(132, Math.max(spacing.xxxl, labelWidth + spacing.xs)),
    maxWidth: '34%',
  } as const;
  const timeTicks = spotChartTimeAxis(data);
  const intraday = data.interval !== '1d' && data.interval !== '1w';
  const latest = data.candles.find(c => c.openTime === selected) ?? data.candles[data.candles.length - 1]!;
  const selectedPoint = analytics.points.find(point => point.openTime === latest.openTime)!;
  const indicatorColor = overlay === 'sma14' ? colors.indicatorB : colors.indicatorA;
  return <>
    <View style={styles.stats} testID="spot-market-analytics">
      <View style={styles.stat}><Text style={styles.note}>Последняя цена</Text><Text style={styles.metric}>{analytics.last} {market.quote}</Text></View>
      <View style={styles.stat}><Text style={styles.note}>Изменение периода</Text><Text style={[styles.metric, { color: analytics.changePercent.startsWith('-') ? colors.negative : analytics.changePercent.startsWith('+') ? colors.positive : colors.textPrimary }]}>{analytics.changePercent}%</Text></View>
      <View style={styles.stat}><Text style={styles.note}>Максимум</Text><Text style={styles.metric}>{analytics.high} {market.quote}</Text></View>
      <View style={styles.stat}><Text style={styles.note}>Минимум</Text><Text style={styles.metric}>{analytics.low} {market.quote}</Text></View>
      <View style={styles.stat}><Text style={styles.note}>Объём периода</Text><Text style={styles.metric}>{analytics.volume} {market.base}</Text></View>
      <View style={styles.stat}><Text style={styles.note}>Свечей со сделками</Text><Text style={styles.metric}>{analytics.populatedBuckets}/{SPOT_CANDLE_LIMIT}</Text></View>
    </View>
    <View style={[styles.axisRow, styles.priceRow]}>
      <View style={[styles.plotArea, styles.plot]}>
        {timeTicks.middle !== null && <View pointerEvents="none" style={styles.gridMiddle} />}
        {ticks.map(tick => <View key={tick.position} pointerEvents="none"
          style={[styles.gridPrice, { top: plotInset + tick.position }]} />)}
        {data.candles.map((c, i) => {
          const open = y(c.open), close = y(c.close);
          const color = units(c.close) >= units(c.open) ? colors.positive : colors.negative;
          const active = latest.openTime === c.openTime;
          const average = overlay === 'none' ? null : analytics.points[i]![overlay];
          return <Pressable key={c.openTime} accessibilityRole="button" accessibilityLabel={describe(c, market)}
            accessibilityState={{ selected: active }} onPress={() => setSelected(c.openTime)}
            style={[styles.slot, active && styles.selectedSlot, { left: `${spotCandleSlot(data, c.openTime) / SPOT_CANDLE_LIMIT * 100}%` }]}>
            <View style={{ position: 'absolute', top: y(c.high), height: Math.max(1, y(c.low) - y(c.high)), width: 1, backgroundColor: color }} />
            <View style={{ position: 'absolute', top: Math.min(open, close), height: Math.max(2, Math.abs(open - close)), width: '70%', backgroundColor: color }} />
            {average !== null && <View pointerEvents="none" style={{ position: 'absolute', top: y(average), width: 5, height: 5,
              borderRadius: 3, backgroundColor: indicatorColor, borderWidth: 1, borderColor: colors.surfaceSunken }} />}
          </Pressable>;
        })}
      </View>
      <View style={axisGutter}>
        {ticks.map(tick => <Text key={tick.position} accessibilityLabel={`${tick.label} ${market.quote}`}
          numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.75}
          style={[styles.axisLabel, styles.priceLabel, { top: plotInset + tick.position - axisLabelHeight / 2 }]}>
          {tick.label}
        </Text>)}
      </View>
    </View>
    <Text style={styles.note}>Объём по свечам · {market.base}</Text>
    <View style={styles.axisRow}>
      <View style={[styles.plotArea, styles.volumePlot]} testID="spot-volume-bars">
        {timeTicks.middle !== null && <View pointerEvents="none" style={styles.gridMiddle} />}
        {data.candles.map((c, i) => <Pressable key={c.openTime} accessibilityRole="button"
          accessibilityLabel={`${stamp(c.openTime)} UTC, объём ${c.volume} ${market.base}`}
          onPress={() => setSelected(c.openTime)}
          style={[styles.volumeSlot, { left: `${spotCandleSlot(data, c.openTime) / SPOT_CANDLE_LIMIT * 100}%` }]}>
          <View style={{ width: '70%', height: Math.max(1, analytics.points[i]!.volumePercent * 0.32), backgroundColor: units(c.close) >= units(c.open) ? colors.positive : colors.negative }} />
        </Pressable>)}
      </View>
      <View style={axisGutter} />
    </View>
    <View style={styles.axisRow}>
      <View style={[styles.plotArea, styles.timeAxis]}>
        <TimeTick time={timeTicks.start} intraday={intraday} align="left" />
        <TimeTick time={timeTicks.middle} intraday={intraday} align="center" />
        <TimeTick time={timeTicks.end} intraday={intraday} align="right" />
      </View>
      <View style={axisGutter} />
    </View>
    <Text style={styles.note} accessibilityLiveRegion="polite">{describe(latest, market)}</Text>
    <View style={styles.stats} testID="spot-selected-indicators">
      <View style={styles.stat}><Text style={[styles.note, { color: colors.indicatorA }]}>SMA 7</Text><Text style={styles.metric}>{selectedPoint.sma7 === null ? '—' : selectedPoint.sma7 + ' ' + market.quote}</Text></View>
      <View style={styles.stat}><Text style={[styles.note, { color: colors.indicatorB }]}>SMA 14</Text><Text style={styles.metric}>{selectedPoint.sma14 === null ? '—' : selectedPoint.sma14 + ' ' + market.quote}</Text></View>
      <View style={styles.stat}><Text style={styles.note}>RSI 14</Text><Text style={styles.metric}>{selectedPoint.rsi14 ?? '—'}</Text></View>
    </View>
    <Text style={styles.note}>Изменение от открытия первой свечи со сделками. Индикаторы требуют непрерывной истории: пропуски сбрасывают расчёт, текущая свеча ещё меняется.</Text>
  </>;
}

function TimeTick({ time, intraday, align }: { time: number | null; intraday: boolean; align: 'left' | 'center' | 'right' }) {
  if (time === null) return <View style={styles.timeTick} />;
  const stamp = new Date(time).toISOString();
  const date = stamp.slice(0, stamp.indexOf('T'));
  const timeOfDay = stamp.slice(stamp.indexOf('T') + 1, stamp.indexOf('T') + 6);
  return <View style={styles.timeTick}>
    <Text accessibilityLabel={`${date} ${timeOfDay} UTC`} style={[styles.axisLabel, { textAlign: align }]}>
      {intraday ? `${timeOfDay}\n${date.slice(-5)}` : date.slice(-5)}
    </Text>
  </View>;
}

export function SpotCandleChart({ market, refreshVersion }: { market: IndependentSpotMarket; refreshVersion: number }) {
  const [interval, setInterval] = useState<SpotCandleInterval>('1h');
  const [overlay, setOverlay] = useState<Overlay>('sma7');
  return <View style={styles.section} testID="spot-hour-candles">
    <Text accessibilityRole="header" style={styles.title}>{market.base}/{market.quote} · {interval === '1h' ? 'Часовые свечи' : 'Свечи'}</Text>
    <View style={styles.picker} accessibilityRole="tablist" accessibilityLabel="Интервал графика">
      {SPOT_CANDLE_INTERVALS.map(value => <Pressable key={value} testID={'spot-candle-interval-' + value}
        accessibilityRole="tab" aria-selected={value === interval} accessibilityState={{ selected: value === interval }}
        onPress={() => setInterval(value)} style={[styles.tab, value === interval && styles.activeTab]}>
        <Text style={[styles.note, value === interval && styles.activeText]}>{value}</Text>
      </Pressable>)}
    </View>
    <View style={styles.picker} accessibilityRole="tablist" accessibilityLabel="Индикатор графика">
      {overlays.map(value => <Pressable key={value} accessibilityRole="tab" testID={'spot-indicator-' + value}
        aria-selected={value === overlay} accessibilityState={{ selected: value === overlay }} onPress={() => setOverlay(value)}
        style={[styles.tab, value === overlay && styles.activeTab]}>
        <Text style={[styles.note, value === overlay && styles.activeText]}>{overlayLabels[value]}</Text>
      </Pressable>)}
    </View>
    <CandleWindow key={interval} market={market} interval={interval} refreshVersion={refreshVersion} overlay={overlay} />
  </View>;
}

function CandleWindow({ market, interval, refreshVersion, overlay }: { market: IndependentSpotMarket; interval: SpotCandleInterval; refreshVersion: number; overlay: Overlay }) {
  const [data, setData] = useState<SpotCandleWindow | null>(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    setError(false);
    setRefreshing(true);
    api.independentSpotCandles(market.symbol, interval, controller.signal).then(
      value => { if (!controller.signal.aborted) { setData(value); setRefreshing(false); } },
      () => { if (!controller.signal.aborted) { setError(true); setRefreshing(false); } },
    );
    return () => controller.abort();
  }, [market.symbol, interval, attempt, refreshVersion]);
  return <>
    <Text style={styles.note}>Последние {labels[interval]} · UTC</Text>
    {data && refreshing && <Text style={styles.note}>Обновляем свечи…</Text>}
    {error ? <>
      <Text accessibilityRole="alert" style={styles.note}>Не удалось загрузить свечи.</Text>
      <Button label="Повторить загрузку свечей" variant="secondary" onPress={() => { setError(false); setAttempt(n => n + 1); }} />
    </> : !data ? <LoadingState message="Загружаем свечи…" /> : data.candles.length ?
      <Bars data={data} market={market} overlay={overlay} /> : <Text style={styles.note}>За {labels[interval]} сделок не было.</Text>}
  </>;
}

const styles = StyleSheet.create({
  section: { gap: spacing.xs, paddingVertical: spacing.sm },
  title: { ...typography.bodyStrong, color: colors.textPrimary },
  note: { ...typography.caption, color: colors.textSecondary, fontVariant: ['tabular-nums'] },
  picker: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
  tab: { minHeight: sizes.touchTarget, justifyContent: 'center', paddingHorizontal: spacing.sm, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border },
  activeTab: { backgroundColor: colors.accentMuted, borderColor: colors.accent },
  activeText: { color: colors.accent },
  axisRow: { flexDirection: 'row' },
  priceRow: { marginVertical: spacing.xs },
  plotArea: { flex: 1, minWidth: 0 },
  plot: { height: height + 2 * plotInset, borderRightWidth: StyleSheet.hairlineWidth, borderColor: colors.border, backgroundColor: colors.surfaceSunken },
  gridPrice: { position: 'absolute', left: 0, right: 0, height: StyleSheet.hairlineWidth, backgroundColor: colors.border },
  gridMiddle: { position: 'absolute', top: 0, bottom: 0, left: '50%', width: StyleSheet.hairlineWidth, backgroundColor: colors.border },
  slot: { position: 'absolute', top: plotInset, height: height + 4, width: '4.1666%', alignItems: 'center' },
  selectedSlot: { backgroundColor: colors.surfaceHigh },
  stats: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
  stat: { flexBasis: '45%', flexGrow: 1, padding: spacing.xs, backgroundColor: colors.surfaceSunken, borderRadius: radius.md },
  metric: { ...typography.bodyStrong, color: colors.textPrimary, fontVariant: ['tabular-nums'] },
  volumePlot: { height: 36, backgroundColor: colors.surfaceSunken, borderBottomWidth: 1, borderColor: colors.border },
  volumeSlot: { position: 'absolute', bottom: 1, height: 34, width: '4.1666%', alignItems: 'center', justifyContent: 'flex-end' },
  axisLabel: { ...typography.caption, color: colors.textSecondary, fontVariant: ['tabular-nums'] },
  priceLabel: { position: 'absolute', left: spacing.xs, right: 0, lineHeight: axisLabelHeight },
  timeAxis: { flexDirection: 'row' },
  timeTick: { flex: 1, minWidth: 0 },
});
