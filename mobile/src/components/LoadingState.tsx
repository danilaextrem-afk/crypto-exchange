import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';

import { colors, sizes, spacing, typography } from '../theme';

interface LoadingStateProps {
  message?: string;
}

export function LoadingState({ message = 'Загружаем данные…' }: LoadingStateProps) {
  return (
    <View accessibilityLabel={message} style={styles.container}>
      <ActivityIndicator color={colors.accent} />
      <Text style={[typography.body, styles.message, { color: colors.textSecondary }]}>{message}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { alignItems: 'center', justifyContent: 'center', padding: sizes.screenPadding * 2 },
  message: { marginTop: spacing.md },
});
