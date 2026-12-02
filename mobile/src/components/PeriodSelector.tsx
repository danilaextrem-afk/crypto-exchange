import { Pressable, StyleSheet, Text, View } from 'react-native';

import { colors, radius, spacing, typography } from '../theme';
import type { ChartPeriod } from '../types/market';
import { CHART_PERIODS } from '../utils/chart';

interface PeriodSelectorProps {
  value: ChartPeriod;
  onChange: (period: ChartPeriod) => void;
}

/** Переключатель периода графика: 24H · 7D · 30D · 1Y. */
export function PeriodSelector({ value, onChange }: PeriodSelectorProps) {
  return (
    <View style={styles.row}>
      {CHART_PERIODS.map((period) => {
        const active = period === value;
        return (
          <Pressable
            key={period}
            accessibilityRole="button"
            accessibilityLabel={`Период ${period}`}
            accessibilityState={{ selected: active }}
            onPress={() => onChange(period)}
            style={[styles.item, { backgroundColor: active ? colors.surfaceHigh : 'transparent' }]}
          >
            <Text style={[typography.bodyStrong, { color: active ? colors.textPrimary : colors.textSecondary }]}>
              {period}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    backgroundColor: colors.blackSheet,
    borderWidth: 1,
    borderColor: colors.hairlineStrong,
    borderRadius: radius.pill,
    padding: spacing.xs,
  },
  item: {
    flex: 1,
    minHeight: 40,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.pill,
  },
});
