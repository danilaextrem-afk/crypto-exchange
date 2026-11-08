import { colors, radius, spacing } from '../theme';

/** Portfolio (stage 9) tokens, derived from the VeltriX design system (src/theme). */
export const portfolioTheme = {
  colors: {
    background: colors.background,
    surface: colors.surface,
    surfaceRaised: colors.surfaceElevated,
    border: colors.border,
    text: colors.textPrimary,
    textMuted: colors.textSecondary,
    accent: colors.accent,
    onAccent: colors.textOnAccent,
    gain: colors.positive,
    loss: colors.negative,
    warning: colors.warning,
    overlay: colors.overlay,
  },
  radius: { sm: radius.sm, md: radius.md, lg: radius.lg },
  spacing: { xs: spacing.xs, sm: spacing.sm, md: spacing.md, lg: spacing.lg, xl: spacing.xl },
} as const;

export type PortfolioTheme = typeof portfolioTheme;
