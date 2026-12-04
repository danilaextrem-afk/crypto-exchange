import { useEffect, useState } from 'react';
import { Pressable, Text, View, StyleSheet } from 'react-native';
import { api } from '../api/runtime';
import { SPOT_CANDLE_INTERVALS, SPOT_CANDLE_LIMIT, spotCandleSlot } from '../api/spotCandles';
import type { SpotCandle, SpotCandleInterval, SpotCandleWindow } from '../api/spotCandles';
import type { IndependentSpotMarket } from '../api/independentSpot';
import { Button, LoadingState } from '../components';
import { colors, radius, sizes, spacing, typography } from '../theme';

const labels: Record<SpotCandleInterval, string> = {
  '1m': '24 минуты', '5m': '2 часа', '15m': '6 часов', '1h': '24 часа',
  '4h': '4 дня', '1d': '24 дня', '1w': '24 недели',
};
const height = 120;
function stamp(time: number) {
  return new Date(time).toISOString().slice(0, 16).replace('T', ' ');
}
function describe(c: SpotCandle, market: IndependentSpotMarket) {
  return `${stamp(c.openTime)} UTC · Открытие ${c.open} · Максимум ${c.high} · Минимум ${c.low} · Закрытие ${c.close} ${market.quote} · Объём ${c.volume} ${market.base}`;
}

function Bars({ data, market }: { data: SpotCandleWindow; market: IndependentSpotMarket }) {
  const [selected, setSelected] = useState<number | null>(null);
  const values = data.candles.flatMap(c => [c.open, c.high, c.low, c.close]);
  const scale = Math.max(...values.map(s => s.split('.')[1]?.length ?? 0));
  function units(s: string) {
    const [whole, fraction = ''] = s.split('.');
    return BigInt(whole + fraction.padEnd(scale, '0'));
  }
  const prices = values.map(units);
  const bottom = prices.reduce((a, b) => a < b ? a : b);
  const top = prices.reduce((a, b) => a > b ? a : b);
  const y = (s: string) => top === bottom ? height / 2 : Number((top - units(s)) * BigInt(height) / (top - bottom));
  const latest = data.candles.find(c => c.openTime === selected) ?? data.candles[data.candles.length - 1]!;
  return <>
    <View style={styles.plot}>
      {data.candles.map(c => {
        const open = y(c.open), close = y(c.close);
        const color = units(c.close) >= units(c.open) ? colors.positive : colors.negative;
        const active = latest.openTime === c.openTime;
        return <Pressable key={c.openTime} accessibilityRole="button" accessibilityLabel={describe(c, market)}
          accessibilityState={{ selected: active }} onPress={() => setSelected(c.openTime)}
          style={[styles.slot, active && styles.selectedSlot, { left: `${spotCandleSlot(data, c.openTime) / SPOT_CANDLE_LIMIT * 100}%` }]}>
          <View style={{ position: 'absolute', top: y(c.high), height: Math.max(1, y(c.low) - y(c.high)), width: 1, backgroundColor: color }} />
          <View style={{ position: 'absolute', top: Math.min(open, close), height: Math.max(2, Math.abs(open - close)), width: '70%', backgroundColor: color }} />
        </Pressable>;
      })}
    </View>
    <View style={styles.axis}>
      <Text style={styles.note}>{stamp(data.from)}</Text>
      <Text style={styles.note}>{stamp(data.until)}</Text>
    </View>
    <Text style={styles.note} accessibilityLiveRegion="polite">{describe(latest, market)}</Text>
  </>;
}

export function SpotCandleChart({ market, refreshVersion }: { market: IndependentSpotMarket; refreshVersion: number }) {
  const [interval, setInterval] = useState<SpotCandleInterval>('1h');
  return <View style={styles.section} testID="spot-hour-candles">
    <Text accessibilityRole="header" style={styles.title}>{market.base}/{market.quote} · {interval === '1h' ? 'Часовые свечи' : 'Свечи'}</Text>
    <View style={styles.picker} accessibilityRole="tablist" accessibilityLabel="Интервал графика">
      {SPOT_CANDLE_INTERVALS.map(value => <Pressable key={value} testID={'spot-candle-interval-' + value}
        accessibilityRole="tab" accessibilityState={{ selected: value === interval }}
        onPress={() => setInterval(value)} style={[styles.tab, value === interval && styles.activeTab]}>
        <Text style={[styles.note, value === interval && styles.activeText]}>{value}</Text>
      </Pressable>)}
    </View>
    <CandleWindow key={interval} market={market} interval={interval} refreshVersion={refreshVersion} />
  </View>;
}

function CandleWindow({ market, interval, refreshVersion }: { market: IndependentSpotMarket; interval: SpotCandleInterval; refreshVersion: number }) {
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
      <Bars data={data} market={market} /> : <Text style={styles.note}>За {labels[interval]} сделок не было.</Text>}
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
  plot: { height: height + 12, marginVertical: spacing.xs, borderBottomWidth: 1, borderColor: colors.border, backgroundColor: colors.surfaceSunken },
  slot: { position: 'absolute', top: 4, height: height + 4, width: '4.1666%', alignItems: 'center' },
  selectedSlot: { backgroundColor: colors.surfaceHigh },
  axis: { flexDirection: 'row', justifyContent: 'space-between', flexWrap: 'wrap', gap: spacing.xs },
});
