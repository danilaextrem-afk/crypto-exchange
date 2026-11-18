import { StyleSheet, Text, TextInput, View } from 'react-native';

import { colors, radius, sizes, spacing, typography } from '../theme';

interface FilterNumberInputProps {
  label: string;
  value: string;
  onChangeText: (text: string) => void;
  placeholder?: string;
  /** true — введено не число: поле подсвечивается и не применяется. */
  invalid?: boolean;
  /** Цифровая клавиатура со знаком минус (для процентов). Иначе обычная, чтобы можно было вводить K, M, B, T. */
  numericKeyboard?: boolean;
}

export function FilterNumberInput({
  label,
  value,
  onChangeText,
  placeholder,
  invalid = false,
  numericKeyboard = false,
}: FilterNumberInputProps) {
  return (
    <View style={styles.field}>
      <Text style={[typography.caption, styles.label, { color: invalid ? colors.negative : colors.textSecondary }]}>
        {invalid ? `${label}: введите число` : label}
      </Text>
      <TextInput
        accessibilityLabel={label}
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
        placeholderTextColor={colors.textTertiary}
        selectionColor={colors.accent}
        keyboardType={numericKeyboard ? 'numeric' : 'default'}
        autoCorrect={false}
        autoCapitalize="none"
        style={[
          typography.body,
          styles.input,
          { borderColor: invalid ? colors.negative : 'transparent', color: colors.textPrimary },
        ]}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  field: { flex: 1 },
  label: { marginBottom: spacing.xs },
  input: {
    height: sizes.inputHeight - 8,
    backgroundColor: colors.surfaceHigh,
    borderWidth: 1,
    borderColor: 'transparent',
    borderRadius: radius.lg,
    paddingHorizontal: spacing.md,
    paddingVertical: 0,
  },
});
