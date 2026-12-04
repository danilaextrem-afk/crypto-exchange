import { useEffect, useState } from 'react';
import { Text, View, StyleSheet } from 'react-native';
import { api } from '../api/runtime';
import type { HourCandle } from '../api/spotCandles';
import type { IndependentSpotMarket } from '../api/independentSpot';
import { Button, LoadingState } from '../components';
import { colors, spacing, typography } from '../theme';

type Window = { from: number; candles: HourCandle[] };
const hour = 3600000;
function describe(c: HourCandle, market: IndependentSpotMarket) {
  const stamp = new Date(c.openTime).toISOString().slice(5, 16).replace('T', ' ');
  return `${stamp} UTC · Открытие ${c.open} · Максимум ${c.high} · Минимум ${c.low} · Закрытие ${c.close} ${market.quote} · Объём ${c.volume} ${market.base}`;
}

function Bars({ data, market }: { data: Window; market: IndependentSpotMarket }) {
  const values = data.candles.flatMap(c => [c.open, c.high, c.low, c.close]);
  const scale = Math.max(...values.map(s => s.split('.')[1]?.length ?? 0));
  function units(s: string) {
    const [whole, fraction = ''] = s.split('.');
    return BigInt(whole + fraction.padEnd(scale, '0'));
  }
  const prices = values.map(units);
  const bottom = prices.reduce((a, b) => a < b ? a : b);
  const top = prices.reduce((a, b) => a > b ? a : b);
  const y = (s: string) => top === bottom ? 30 : Number((top - units(s)) * BigInt(60) / (top - bottom));
  const latest = data.candles[data.candles.length - 1];
  return <>
    <View style={styles.plot}>
      {data.candles.map(c => {
        const open = y(c.open), close = y(c.close);
        const color = units(c.close) >= units(c.open) ? colors.positive : colors.negative;
        return <View key={c.openTime} accessible accessibilityLabel={describe(c, market)}
          style={[styles.slot, { left: `${(c.openTime - data.from) / hour / 24 * 100}%` }]}>
          <View style={{ position: 'absolute', top: y(c.high), height: Math.max(1, y(c.low) - y(c.high)), width: 1, backgroundColor: color }} />
          <View style={{ position: 'absolute', top: Math.min(open, close), height: Math.max(2, Math.abs(open - close)), width: '70%', backgroundColor: color }} />
        </View>;
      })}
    </View>
    <Text style={styles.note}>{describe(latest, market)}</Text>
  </>;
}

export function SpotCandleChart({ market }: { market: IndependentSpotMarket }) {
  const [data, setData] = useState<Window | null>(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    api.independentSpotCandles(market.symbol, controller.signal).then(
      value => { if (!controller.signal.aborted) setData(value); },
      () => { if (!controller.signal.aborted) setError(true); },
    );
    return () => controller.abort();
  }, [market.symbol, attempt]);
  return <View style={styles.section} testID="spot-hour-candles">
    <Text accessibilityRole="header" style={styles.title}>{market.base}/{market.quote} · Часовые свечи</Text>
    <Text style={styles.note}>Последние 24 часа · UTC</Text>
    {error ? <>
      <Text accessibilityRole="alert" style={styles.note}>Не удалось загрузить свечи.</Text>
      <Button label="Повторить загрузку свечей" variant="secondary" onPress={() => { setError(false); setAttempt(n => n + 1); }} />
    </> : !data ? <LoadingState message="Загружаем свечи…" /> : data.candles.length ?
      <Bars data={data} market={market} /> : <Text style={styles.note}>За 24 часа сделок не было.</Text>}
  </View>;
}

const styles = StyleSheet.create({
  section: { gap: spacing.xs, paddingVertical: spacing.sm },
  title: { ...typography.bodyStrong, color: colors.textPrimary },
  note: { ...typography.caption, color: colors.textSecondary, fontVariant: ['tabular-nums'] },
  plot: { height: 72, marginVertical: spacing.xs, borderBottomWidth: 1, borderColor: colors.border, backgroundColor: colors.surfaceSunken },
  slot: { position: 'absolute', top: 4, height: 64, width: '4.16%', alignItems: 'center' },
});
