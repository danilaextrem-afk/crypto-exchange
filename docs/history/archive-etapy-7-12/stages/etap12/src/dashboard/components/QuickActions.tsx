import { Pressable, StyleSheet, Text, View } from 'react-native';

import { dashboardColors, dashboardRadius, dashboardSpacing } from '../theme';

export interface QuickAction {
  readonly key: string;
  readonly label: string;
  readonly glyph: string;
  /** Нет обработчика — кнопка неактивна (раздел ещё не подключён). */
  readonly onPress?: () => void;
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
            accessibilityState={{ disabled: !enabled }}
            disabled={!enabled}
            onPress={action.onPress}
            style={({ pressed }) => [
              styles.item,
              { width: itemWidth },
              !enabled && styles.disabled,
              pressed && styles.pressed,
            ]}
          >
            <Text style={styles.glyph}>{action.glyph}</Text>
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
    borderColor: dashboardColors.border,
    borderWidth: 1,
    borderRadius: dashboardRadius.md,
    paddingVertical: dashboardSpacing.md,
    alignItems: 'center',
  },
  glyph: { fontSize: 22, marginBottom: 6 },
  label: { color: dashboardColors.textPrimary, fontSize: 12, fontWeight: '700' },
  disabled: { opacity: 0.4 },
  pressed: { backgroundColor: dashboardColors.surfaceElevated },
});
