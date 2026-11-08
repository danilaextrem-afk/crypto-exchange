import { StyleSheet, Text, View } from 'react-native';

import { formatPercent, trendOf } from '../format';
import { dashboardColors, dashboardRadius } from '../theme';

interface ChangePillProps {
  percent: number | null | undefined;
}

/** Изменение цены: зелёный для роста, красный для падения, серый — если данных нет. */
export function ChangePill({ percent }: ChangePillProps) {
  const trend = trendOf(percent);
  const color =
    trend === 'up' ? dashboardColors.positive : trend === 'down' ? dashboardColors.negative : dashboardColors.textSecondary;
  const background =
    trend === 'up' ? dashboardColors.positiveSoft : trend === 'down' ? dashboardColors.negativeSoft : dashboardColors.neutralSoft;
  return (
    <View style={[styles.pill, { backgroundColor: background }]}>
      <Text style={[styles.text, { color }]}>{formatPercent(percent)}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  pill: { borderRadius: dashboardRadius.pill, paddingHorizontal: 10, paddingVertical: 4, minWidth: 72, alignItems: 'center' },
  text: { fontSize: 13, fontWeight: '700', fontVariant: ['tabular-nums'] },
});
