import { elevation } from '../../theme';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { tapHaptic } from '../../ui/motion';
import { dashboardColors, dashboardRadius, dashboardSpacing } from '../theme';

export interface QuickAction {
  readonly key: string;
  readonly label: string;
  /** MaterialIcons name. */
  readonly icon: keyof typeof MaterialIcons.glyphMap;
  /** Нет обработчика — кнопка неактивна (раздел ещё не подключён). */
  readonly onPress?: () => void;
  /** Longer description for screen readers when the short label is not enough. */
  readonly hint?: string;
}

interface QuickActionsProps {
  actions: readonly QuickAction[];
  columns: number;
  containerWidth: number;
}

export function QuickActions({ actions, columns, containerWidth }: QuickActionsProps) {
  const gap = dashboardSpacing.sm;
  const itemWidth = Math.floor((containerWidth - gap * (columns - 1)) / columns);
  return (
    <View style={styles.grid}>
      {actions.map((action) => {
        const enabled = action.onPress !== undefined;
        return (
          <Pressable
            key={action.key}
            accessibilityRole="button"
            accessibilityLabel={action.label}
            accessibilityHint={action.hint}
            accessibilityState={{ disabled: !enabled }}
            disabled={!enabled}
            onPressIn={() => tapHaptic('light')}
            onPress={action.onPress}
            style={({ pressed }) => [
              styles.item,
              { width: itemWidth },
              !enabled && styles.disabled,
              pressed && styles.pressed,
              // Answers at the moment of touch (HIG → Feedback): the tile sinks slightly.
              pressed && styles.sunk,
            ]}
          >
            <View style={styles.iconWrap}>
              <MaterialIcons name={action.icon} size={20} color={dashboardColors.accent} />
            </View>
            <Text style={styles.label} numberOfLines={1}>
              {action.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: dashboardSpacing.sm },
  item: {
    backgroundColor: dashboardColors.surface,
    // Design system v2: light on graphite — a hairline on top and a soft shadow below.
    boxShadow: elevation.panel,
    borderColor: dashboardColors.border,
    borderWidth: 1,
    borderRadius: dashboardRadius.lg,
    paddingVertical: dashboardSpacing.md,
    alignItems: 'center',
  },
  iconWrap: { width: 38, height: 38, borderRadius: 19, backgroundColor: dashboardColors.surfaceElevated, alignItems: 'center', justifyContent: 'center', marginBottom: 8 },
  label: { color: dashboardColors.textPrimary, fontSize: 13, fontWeight: '600' },
  disabled: { opacity: 0.4 },
  pressed: { backgroundColor: dashboardColors.surfaceElevated },
  sunk: { transform: [{ scale: 0.97 }] },
});
