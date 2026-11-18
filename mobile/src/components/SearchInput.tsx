import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { colors, radius, sizes, spacing, typography } from '../theme';

interface SearchInputProps {
  value: string;
  onChangeText: (text: string) => void;
  placeholder?: string;
}

export function SearchInput({ value, onChangeText, placeholder = 'Поиск по названию или тикеру' }: SearchInputProps) {
  return (
    <View style={styles.container}>
      <TextInput
        accessibilityLabel="Поиск монет"
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
        placeholderTextColor={colors.textTertiary}
        selectionColor={colors.accent}
        autoCorrect={false}
        autoCapitalize="none"
        returnKeyType="search"
        style={[typography.body, styles.input]}
      />
      {value.length > 0 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Очистить поиск"
          onPress={() => onChangeText('')}
          style={styles.clear}
        >
          <Text style={[typography.bodyStrong, { color: colors.textSecondary }]}>✕</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    alignItems: 'center',
    height: sizes.inputHeight,
    backgroundColor: colors.surfaceHigh,
    borderColor: 'transparent',
    borderWidth: 1,
    borderRadius: radius.xl,
    paddingLeft: spacing.lg,
  },
  input: { flex: 1, height: sizes.inputHeight, color: colors.textPrimary, paddingVertical: 0 },
  clear: {
    width: sizes.touchTarget,
    height: sizes.touchTarget,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
