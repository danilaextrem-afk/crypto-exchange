import { StyleProp, StyleSheet, Text, TextStyle } from 'react-native';

import { colors, TextVariantName, typography } from '../theme';
import { formatPrice } from '../utils/format';

interface PriceTextProps {
  /** Цена. null/undefined — данных нет, покажем «—». */
  value: number | null | undefined;
  currency?: string;
  variant?: TextVariantName;
  color?: string;
  style?: StyleProp<TextStyle>;
}

export function PriceText({
  value,
  currency = 'USD',
  variant = 'bodyStrong',
  color = colors.textPrimary,
  style,
}: PriceTextProps) {
  const text = formatPrice(value, currency);
  return (
    <Text
      accessibilityLabel={value == null ? 'Цена недоступна' : `Цена ${text}`}
      style={[typography[variant], styles.numbers, { color }, style]}
    >
      {text}
    </Text>
  );
}

const styles = StyleSheet.create({
  // Цифры одной ширины: цена не «прыгает» при обновлении.
  numbers: { fontVariant: ['tabular-nums'] },
});
