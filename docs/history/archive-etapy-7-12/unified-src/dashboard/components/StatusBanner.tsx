import { Pressable, StyleSheet, Text, View } from 'react-native';

import { dashboardColors, dashboardRadius, dashboardSpacing } from '../theme';

interface StatusBannerProps {
  message: string;
  actionLabel?: string;
  onAction?: () => void;
}

/** Предупреждение о частичной ошибке или устаревших данных. */
export function StatusBanner({ message, actionLabel, onAction }: StatusBannerProps) {
  return (
    <View style={styles.banner} accessibilityRole="alert">
      <Text style={styles.text}>{message}</Text>
      {actionLabel !== undefined && onAction !== undefined ? (
        <Pressable accessibilityRole="button" onPress={onAction} hitSlop={8}>
          <Text style={styles.action}>{actionLabel}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    backgroundColor: dashboardColors.warningSoft,
    borderColor: dashboardColors.warning,
    borderWidth: 1,
    borderRadius: dashboardRadius.md,
    padding: dashboardSpacing.md,
  },
  text: { color: dashboardColors.textPrimary, fontSize: 13, lineHeight: 18 },
  action: { color: dashboardColors.warning, fontSize: 13, fontWeight: '800', marginTop: dashboardSpacing.sm },
});
