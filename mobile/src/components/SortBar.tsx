import { Pressable, ScrollView, StyleSheet, Text } from 'react-native';

import { colors, radius, sizes, spacing, typography } from '../theme';
import type { SortKey, SortState } from '../types/market';
import { DEFAULT_DIRECTION } from '../utils/coins';

const OPTIONS: readonly { key: SortKey; label: string }[] = [
  { key: 'rank', label: 'Капитализация' },
  { key: 'price', label: 'Цена' },
  { key: 'change', label: 'Изменение 24ч' },
  { key: 'name', label: 'Название' },
];

interface SortBarProps {
  value: SortState;
  onChange: (next: SortState) => void;
}

/** Выбор сортировки. Повторное нажатие на активный критерий меняет направление. */
export function SortBar({ value, onChange }: SortBarProps) {
  const handlePress = (key: SortKey): void => {
    if (value.key === key) {
      onChange({ key, direction: value.direction === 'asc' ? 'desc' : 'asc' });
    } else {
      onChange({ key, direction: DEFAULT_DIRECTION[key] });
    }
  };

  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.row}>
      {OPTIONS.map(({ key, label }) => {
        const active = value.key === key;
        const arrow = active ? (value.direction === 'asc' ? ' ▲' : ' ▼') : '';
        return (
          <Pressable
            key={key}
            accessibilityRole="button"
            accessibilityLabel={`Сортировать: ${label}`}
            accessibilityState={{ selected: active }}
            onPress={() => handlePress(key)}
            style={[
              styles.chip,
              {
                backgroundColor: active ? colors.surfaceHigh : colors.surfaceElevated,
                borderColor: active ? colors.accentBorder : colors.hairlineStrong,
              },
            ]}
          >
            <Text style={[typography.caption, { color: active ? colors.textPrimary : colors.textSecondary, fontWeight: active ? '700' : '500' }]}>
              {label}
              {arrow}
            </Text>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  row: { paddingHorizontal: sizes.screenPadding },
  chip: {
    minHeight: 36,
    justifyContent: 'center',
    borderWidth: 1,
    borderRadius: radius.pill,
    paddingHorizontal: spacing.lg,
    marginRight: spacing.sm,
  },
});
