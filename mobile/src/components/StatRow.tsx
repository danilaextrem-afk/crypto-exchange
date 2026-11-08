import { StyleSheet, Text, View } from 'react-native';

import { colors, spacing, typography } from '../theme';

interface StatRowProps {
  label: string;
  value: string;
  /** Тонкая линия сверху, чтобы отделить строку от предыдущей. */
  divider?: boolean;
}

export function StatRow({ label, value, divider = false }: StatRowProps) {
  return (
    <View style={[styles.row, divider && styles.divider]}>
      <Text style={[typography.body, styles.label, { color: colors.textSecondary }]}>{label}</Text>
      <Text style={[typography.bodyStrong, styles.value, { color: colors.textPrimary }]}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: spacing.md,
  },
  divider: { borderTopWidth: 1, borderColor: colors.border },
  label: { flex: 1, marginRight: spacing.md },
  value: { textAlign: 'right', fontVariant: ['tabular-nums'] },
});
