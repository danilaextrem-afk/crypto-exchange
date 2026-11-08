import { StyleSheet, Text, View } from 'react-native';

import { colors, sizes, spacing, typography } from '../theme';
import { Button } from './Button';

interface EmptyStateProps {
  title: string;
  message?: string;
  /** Кнопка показывается только если переданы и подпись, и действие. */
  actionLabel?: string;
  onAction?: () => void;
}

export function EmptyState({ title, message, actionLabel, onAction }: EmptyStateProps) {
  return (
    <View style={styles.container}>
      <Text style={[typography.heading, styles.centered, { color: colors.textPrimary }]}>{title}</Text>
      {message ? (
        <Text style={[typography.body, styles.centered, styles.message, { color: colors.textSecondary }]}>
          {message}
        </Text>
      ) : null}
      {actionLabel && onAction ? <Button label={actionLabel} onPress={onAction} style={styles.action} /> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { alignItems: 'center', justifyContent: 'center', padding: sizes.screenPadding * 2 },
  centered: { textAlign: 'center' },
  message: { marginTop: spacing.sm },
  action: { marginTop: spacing.xl, alignSelf: 'stretch' },
});
