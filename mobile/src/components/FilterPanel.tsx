import { Pressable, StyleSheet, Text, View } from 'react-native';

import { colors, radius, sizes, spacing, typography } from '../theme';
import type { ChangePeriod, FilterForm, NumericFormField, TrendFilter } from '../utils/explorer';
import { Button } from './Button';
import { FilterNumberInput } from './FilterNumberInput';

interface SegmentedProps<T extends string> {
  options: readonly { readonly value: T; readonly label: string }[];
  value: T;
  onChange: (value: T) => void;
}

function Segmented<T extends string>({ options, value, onChange }: SegmentedProps<T>) {
  return (
    <View style={styles.segmented}>
      {options.map((option) => {
        const active = option.value === value;
        return (
          <Pressable
            key={option.value}
            accessibilityRole="button"
            accessibilityLabel={option.label}
            accessibilityState={{ selected: active }}
            onPress={() => onChange(option.value)}
            style={[styles.segment, { backgroundColor: active ? colors.surfaceHigh : 'transparent' }]}
          >
            <Text style={[typography.caption, { color: active ? colors.textPrimary : colors.textSecondary, fontWeight: active ? '700' : '500' }]}>
              {option.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const PERIOD_OPTIONS: readonly { value: ChangePeriod; label: string }[] = [
  { value: '24h', label: 'За 24 часа' },
  { value: '7d', label: 'За 7 дней' },
];

const TREND_OPTIONS: readonly { value: TrendFilter; label: string }[] = [
  { value: 'any', label: 'Все' },
  { value: 'up', label: 'Растут' },
  { value: 'down', label: 'Падают' },
];

interface FilterPanelProps {
  form: FilterForm;
  onChange: (patch: Partial<FilterForm>) => void;
  onReset: () => void;
  /** Поля, в которые введено не число. */
  invalid: readonly NumericFormField[];
  warnings: readonly string[];
  activeCount: number;
}

/** Панель фильтров: цена, капитализация, объём, рост/падение и диапазон изменения цены. */
export function FilterPanel({ form, onChange, onReset, invalid, warnings, activeCount }: FilterPanelProps) {
  const isInvalid = (field: NumericFormField): boolean => invalid.includes(field);

  return (
    <View style={styles.panel}>
      <Text style={[typography.bodyStrong, styles.title, { color: colors.textPrimary }]}>Цена, $</Text>
      <View style={styles.row}>
        <FilterNumberInput
          label="От"
          value={form.minPrice}
          onChangeText={(text) => onChange({ minPrice: text })}
          placeholder="напр. 0.5"
          invalid={isInvalid('minPrice')}
        />
        <View style={styles.gap} />
        <FilterNumberInput
          label="До"
          value={form.maxPrice}
          onChangeText={(text) => onChange({ maxPrice: text })}
          placeholder="напр. 100"
          invalid={isInvalid('maxPrice')}
        />
      </View>

      <Text style={[typography.bodyStrong, styles.title, { color: colors.textPrimary }]}>Размер рынка, $</Text>
      <View style={styles.row}>
        <FilterNumberInput
          label="Капитализация от"
          value={form.minMarketCap}
          onChangeText={(text) => onChange({ minMarketCap: text })}
          placeholder="напр. 100M"
          invalid={isInvalid('minMarketCap')}
        />
        <View style={styles.gap} />
        <FilterNumberInput
          label="Объём 24ч от"
          value={form.minVolume}
          onChangeText={(text) => onChange({ minVolume: text })}
          placeholder="напр. 5M"
          invalid={isInvalid('minVolume')}
        />
      </View>
      <Text style={[typography.caption, styles.hint, { color: colors.textSecondary }]}>
        Можно писать K, M, B, T: 100M = 100 миллионов.
      </Text>

      <Text style={[typography.bodyStrong, styles.title, { color: colors.textPrimary }]}>Динамика цены</Text>
      <Segmented options={PERIOD_OPTIONS} value={form.changePeriod} onChange={(value) => onChange({ changePeriod: value })} />
      <View style={styles.spacer} />
      <Segmented options={TREND_OPTIONS} value={form.trend} onChange={(value) => onChange({ trend: value })} />
      <View style={[styles.row, styles.rowTop]}>
        <FilterNumberInput
          label="Изменение от, %"
          value={form.minChange}
          onChangeText={(text) => onChange({ minChange: text })}
          placeholder="напр. -5"
          invalid={isInvalid('minChange')}
          numericKeyboard
        />
        <View style={styles.gap} />
        <FilterNumberInput
          label="до, %"
          value={form.maxChange}
          onChangeText={(text) => onChange({ maxChange: text })}
          placeholder="напр. 20"
          invalid={isInvalid('maxChange')}
          numericKeyboard
        />
      </View>

      {warnings.map((warning) => (
        <Text key={warning} style={[typography.caption, styles.warning, { color: colors.warning }]}>
          {warning}
        </Text>
      ))}

      <Button
        label="Сбросить фильтры"
        variant="secondary"
        onPress={onReset}
        disabled={activeCount === 0 && invalid.length === 0}
        style={styles.reset}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  panel: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radius.lg,
    padding: spacing.lg,
    marginHorizontal: sizes.screenPadding,
    marginTop: spacing.md,
  },
  title: { marginTop: spacing.md, marginBottom: spacing.sm },
  row: { flexDirection: 'row' },
  rowTop: { marginTop: spacing.md },
  gap: { width: spacing.md },
  hint: { marginTop: spacing.sm },
  spacer: { height: spacing.sm },
  segmented: {
    flexDirection: 'row',
    backgroundColor: colors.surfaceElevated,
    borderRadius: radius.md,
    padding: spacing.xs,
  },
  segment: {
    flex: 1,
    minHeight: 36,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.sm,
  },
  warning: { marginTop: spacing.md },
  reset: { marginTop: spacing.lg },
});
