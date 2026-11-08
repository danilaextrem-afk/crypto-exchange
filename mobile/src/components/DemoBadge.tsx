import { StyleSheet, Text, View } from 'react-native';

import { colors, radius, spacing, typography } from '../theme';

interface DemoBadgeProps {
  label?: string;
}

/** Explicit DEMO marker: everything involving money in VeltriX is virtual. */
export function DemoBadge({ label = 'DEMO' }: DemoBadgeProps) {
  return (
    <View accessibilityLabel="Демонстрационный режим: виртуальные средства" style={styles.badge}>
      <View style={styles.dot} />
      <Text style={[typography.label, { color: colors.accent }]}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  badge: {
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    borderWidth: 1,
    borderColor: colors.accentBorder,
    borderRadius: radius.pill,
    paddingHorizontal: spacing.sm,
    paddingVertical: 3,
  },
  dot: { width: 5, height: 5, borderRadius: 3, backgroundColor: colors.accent },
});
