import { Pressable, ScrollView, StyleSheet, Text } from 'react-native';

import { colors, radius, sizes, spacing, typography } from '../theme';

export interface CategoryChip {
  readonly key: string;
  readonly label: string;
}

interface CategoryChipsProps {
  chips: readonly CategoryChip[];
  selectedKey: string;
  onSelect: (key: string) => void;
}

/** Горизонтальный список категорий. Выбранная категория залита акцентным цветом. */
export function CategoryChips({ chips, selectedKey, onSelect }: CategoryChipsProps) {
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.row}>
      {chips.map(({ key, label }) => {
        const active = key === selectedKey;
        return (
          <Pressable
            key={key}
            accessibilityRole="button"
            accessibilityLabel={`Категория: ${label}`}
            accessibilityState={{ selected: active }}
            onPress={() => onSelect(key)}
            style={[
              styles.chip,
              {
                backgroundColor: active ? colors.surfaceHigh : colors.surfaceElevated,
                borderColor: active ? colors.accentBorder : colors.hairlineStrong,
              },
            ]}
          >
            <Text style={[typography.bodyStrong, { color: active ? colors.textPrimary : colors.textSecondary }]}>
              {label}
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
    minHeight: 40,
    justifyContent: 'center',
    borderWidth: 1,
    borderRadius: radius.pill,
    paddingHorizontal: spacing.lg,
    marginRight: spacing.sm,
  },
});
