import { Pressable, ScrollView, StyleSheet, Text } from 'react-native';

import { colors, radius, sizes, spacing, typography } from '../theme';
import { DEFAULT_EXPLORER_DIRECTION, ExplorerSort, ExplorerSortKey } from '../utils/explorer';

const OPTIONS: readonly { key: ExplorerSortKey; label: string }[] = [
  { key: 'marketCap', label: 'Капитализация' },
  { key: 'price', label: 'Цена' },
  { key: 'change24h', label: 'Изм. 24ч' },
  { key: 'change7d', label: 'Изм. 7д' },
  { key: 'volume', label: 'Объём 24ч' },
  { key: 'name', label: 'Название' },
];

interface ExplorerSortBarProps {
  value: ExplorerSort;
  onChange: (next: ExplorerSort) => void;
}

/** Выбор сортировки. Повторное нажатие на активный критерий меняет направление: ▲ по возрастанию, ▼ по убыванию. */
export function ExplorerSortBar({ value, onChange }: ExplorerSortBarProps) {
  const handlePress = (key: ExplorerSortKey): void => {
    if (value.key === key) {
      onChange({ key, direction: value.direction === 'asc' ? 'desc' : 'asc' });
    } else {
      onChange({ key, direction: DEFAULT_EXPLORER_DIRECTION[key] });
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
