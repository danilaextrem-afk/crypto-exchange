import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { ReactNode } from 'react';
import { usePathname } from 'expo-router';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { colors, radius, sizes, spacing, typography } from '../theme';
import { useLayout } from '../ui/layout';

/** Pages that are in the desktop sidebar: on a computer they need no back button. */
const SIDEBAR_PAGES = new Set(['/history', '/assistant', '/support', '/settings', '/about']);

interface ScreenHeaderProps {
  title: string;
  subtitle?: string;
  /** Shows a back button on the left. */
  onBack?: () => void;
  /** Optional element on the right (badge or action). */
  right?: ReactNode;
}

export function ScreenHeader({ title, subtitle, onBack, right }: ScreenHeaderProps) {
  const { desktop } = useLayout();
  const path = usePathname();
  const showBack = onBack !== undefined && !(desktop && SIDEBAR_PAGES.has(path));
  return (
    <View style={[styles.container, desktop && styles.containerDesk]}>
      {showBack ? (
        <Pressable accessibilityRole="button" accessibilityLabel="Назад" onPress={onBack} hitSlop={8} style={({ pressed }) => [styles.back, pressed && styles.pressed]}>
          <MaterialIcons name="arrow-back" size={22} color={colors.textPrimary} />
        </Pressable>
      ) : null}
      <View style={styles.texts}>
        <Text accessibilityRole="header" numberOfLines={1} style={[typography.title, { color: colors.textPrimary }]}>
          {title}
        </Text>
        {subtitle ? <Text style={[typography.caption, styles.subtitle]}>{subtitle}</Text> : null}
      </View>
      {right ? <View style={styles.right}>{right}</View> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: sizes.screenPadding,
    paddingTop: spacing.sm,
    paddingBottom: spacing.md,
    gap: spacing.md,
  },
  back: {
    width: 40,
    height: 40,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: colors.hairlineStrong,
    backgroundColor: colors.surfaceElevated,
    alignItems: 'center',
    justifyContent: 'center',
  },
  containerDesk: { paddingHorizontal: spacing.xl, paddingTop: spacing.lg },
  pressed: { backgroundColor: colors.surfaceElevated },
  texts: { flex: 1 },
  subtitle: { marginTop: spacing.xxs, color: colors.textSecondary },
  right: { marginLeft: spacing.sm },
});
