import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import type { SpotExecutionActivity, SpotTurnoverWindow } from '../api/spotTurnoverChart';
import { SPOT_TURNOVER_WINDOWS, spotTurnoverChart } from '../api/spotTurnoverChart';
import { Chip } from '../ui/kit';
import { colors, radius, spacing, typography } from '../theme';

/** Pure snapshot visualization: no API calls, no data outside the currently selected filters. */
export function IndependentSpotTurnoverChart({ activity }: { activity: SpotExecutionActivity }) {
  const [selected, setSelected] = useState<string | null>(null);
  const [window, setWindow] = useState<SpotTurnoverWindow>(7);
  const symbol = activity.markets.find(market => market.symbol === selected)?.symbol ?? activity.markets[0]?.symbol;
  const chart = symbol ? spotTurnoverChart(activity, symbol, window) : null;
  if (!chart) return null;
  return <View style={styles.section} testID="independent-spot-turnover">
    <Text accessibilityRole="header" style={styles.title}>Динамика торгового оборота</Text>
    <View style={styles.picker}>
      {activity.markets.map(market => <Chip key={market.symbol} label={market.symbol}
        selected={symbol === market.symbol} onPress={() => setSelected(market.symbol)} />)}
    </View>
    <View style={styles.picker}>
      {SPOT_TURNOVER_WINDOWS.map(days => <Chip key={days} label={days === 7 ? '7 дней' : '30 дней'}
        selected={window === days} onPress={() => setWindow(days)} />)}
    </View>
    <Text style={styles.note}>{chart.start} — {chart.end} UTC · до даты последнего исполнения в снимке.</Text>
    <Text style={styles.note}>Валовой оборот в активе котировки выбранной пары до комиссий. Не прибыль.</Text>
    {chart.hasEarlier && <Text style={styles.note}>Часть истории не вошла в снимок. Пустые дни не означают отсутствие сделок в полной истории.</Text>}
    <Text style={styles.total}>{chart.total}</Text>
    <Text style={styles.note}>Оборот в снимке за период · {chart.count} исполнений</Text>
    <View style={styles.legend}>
      <View style={styles.legendItem}><View style={[styles.dot, styles.buy]} /><Text style={styles.note}>Покупки: {chart.buy}</Text></View>
      <View style={styles.legendItem}><View style={[styles.dot, styles.sell]} /><Text style={styles.note}>Продажи: {chart.sell}</Text></View>
    </View>
    <Text style={styles.note}>Максимальный оборот дня: {chart.peak}. Все столбцы в одном масштабе.</Text>
    {chart.days.map(day => <View key={day.date} style={styles.day} accessible
      accessibilityLabel={day.count ? `${day.date}, покупок на ${day.buy}, продаж на ${day.sell}, оборот ${day.total}, исполнений ${day.count}` : `${day.date}, в снимке нет исполнений`}>
      <View style={styles.dayHead}><Text style={styles.note}>{day.date}</Text>
        <Text style={styles.note}>{day.count ? day.total : 'Нет в снимке'}</Text></View>
      <View style={styles.track}>
        <View style={[styles.buy, { width: `${day.buyBasisPoints / 100}%` }]} />
        <View style={[styles.sell, { width: `${day.sellBasisPoints / 100}%` }]} />
      </View>
      {day.count > 0 && <Text style={styles.note}>Покупки {day.buy} · Продажи {day.sell}</Text>}
    </View>)}
  </View>;
}
const styles = StyleSheet.create({
  section: { borderTopWidth: 1, borderTopColor: colors.hairline, paddingTop: spacing.sm, gap: spacing.sm },
  title: { ...typography.bodyStrong, color: colors.textPrimary },
  note: { ...typography.caption, color: colors.textSecondary, fontVariant: ['tabular-nums'] },
  total: { ...typography.bodyStrong, color: colors.textPrimary, fontVariant: ['tabular-nums'] },
  picker: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
  legend: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  legendItem: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  dot: { width: 8, height: 8, borderRadius: radius.pill },
  buy: { backgroundColor: colors.positive },
  sell: { backgroundColor: colors.negative },
  day: { gap: spacing.xs },
  dayHead: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', gap: spacing.xs },
  track: { flexDirection: 'row', height: 10, borderRadius: radius.pill, overflow: 'hidden', backgroundColor: colors.surfaceHigh },
});
