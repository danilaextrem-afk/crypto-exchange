import { colors, radius, spacing } from '../theme';

/** Dashboard tokens, derived from the VeltriX design system (src/theme). */
export const dashboardColors = {
  background: colors.background,
  surface: colors.surface,
  surfaceElevated: colors.surfaceElevated,
  border: colors.border,
  textPrimary: colors.textPrimary,
  textSecondary: colors.textSecondary,
  textDisabled: colors.textDisabled,
  positive: colors.positive,
  positiveSoft: colors.positiveMuted,
  negative: colors.negative,
  negativeSoft: colors.negativeMuted,
  neutralSoft: 'rgba(167, 170, 176, 0.14)',
  warning: colors.warning,
  warningSoft: colors.warningMuted,
  accent: colors.accent,
} as const;

export const dashboardSpacing = { xs: spacing.xs, sm: spacing.sm, md: spacing.md, lg: spacing.lg, xl: spacing.xl, xxl: spacing.xxl } as const;
export const dashboardRadius = { sm: radius.sm, md: radius.md, lg: radius.lg, pill: radius.pill } as const;
