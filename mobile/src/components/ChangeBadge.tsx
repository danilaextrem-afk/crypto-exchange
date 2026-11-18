import { StyleProp, StyleSheet, Text, View, ViewStyle } from 'react-native';

import { colors, radius, spacing, typography } from '../theme';
import { formatPercent, roundPercent } from '../utils/format';

interface ChangeBadgeProps {
  /** Изменение за сутки в процентах. null/undefined — данных нет. */
  percent: number | null | undefined;
  style?: StyleProp<ViewStyle>;
  /** On a lime sheet: black pill, so the market colours stay readable. */
  onSheet?: boolean;
}

type Tone = 'positive' | 'negative' | 'neutral';

const palette: Record<Tone, { background: string; foreground: string; arrow: string }> = {
  positive: { background: colors.positiveMuted, foreground: colors.positive, arrow: '▲ ' },
  negative: { background: colors.negativeMuted, foreground: colors.negative, arrow: '▼ ' },
  neutral: { background: colors.surfaceElevated, foreground: colors.textSecondary, arrow: '' },
};

export function ChangeBadge({ percent, style, onSheet = false }: ChangeBadgeProps) {
  const rounded = roundPercent(percent);
  const tone: Tone = rounded === null || rounded === 0 ? 'neutral' : rounded > 0 ? 'positive' : 'negative';
  const { background, foreground, arrow } = palette[tone];

  return (
    <View
      accessibilityLabel={`Изменение за сутки: ${formatPercent(percent)}`}
      style={[styles.badge, { backgroundColor: onSheet ? colors.onSheet : background }, style]}
    >
      <Text style={[typography.caption, styles.text, { color: foreground }]}>
        {arrow}
        {formatPercent(percent, false)}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  badge: {
    alignSelf: 'flex-start',
    borderRadius: radius.pill,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  text: { fontWeight: '600', fontVariant: ['tabular-nums'] },
});
