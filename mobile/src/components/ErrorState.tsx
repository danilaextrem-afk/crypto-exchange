import { StyleSheet, Text, View } from 'react-native';

import { colors, sizes, spacing, typography } from '../theme';
import { Button } from './Button';

interface ErrorStateProps {
  title?: string;
  message?: string;
  /** Если передан — показываем кнопку «Повторить». */
  onRetry?: () => void;
  retryLabel?: string;
}

export function ErrorState({
  title = 'Не удалось загрузить данные',
  message = 'Проверьте подключение к интернету и попробуйте ещё раз.',
  onRetry,
  retryLabel = 'Повторить',
}: ErrorStateProps) {
  return (
    <View accessibilityRole="alert" style={styles.container}>
      <Text style={[typography.heading, styles.centered, { color: colors.negative }]}>{title}</Text>
      <Text style={[typography.body, styles.centered, styles.message, { color: colors.textSecondary }]}>
        {message}
      </Text>
      {onRetry ? <Button label={retryLabel} variant="secondary" onPress={onRetry} style={styles.action} /> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { alignItems: 'center', justifyContent: 'center', padding: sizes.screenPadding * 2 },
  centered: { textAlign: 'center' },
  message: { marginTop: spacing.sm },
  action: { marginTop: spacing.xl, alignSelf: 'stretch' },
});
