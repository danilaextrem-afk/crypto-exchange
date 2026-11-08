import { colors } from '../../../theme';

/**
 * Converter theme. DARK_THEME is derived from the VeltriX design system; the app is dark-only,
 * LIGHT_THEME is kept for the module's own tests and for embedding elsewhere.
 */
export interface ConverterTheme {
  background: string;
  surface: string;
  surfaceAlt: string;
  border: string;
  text: string;
  textSecondary: string;
  textMuted: string;
  accent: string;
  accentText: string;
  danger: string;
  dangerSurface: string;
  warning: string;
  warningSurface: string;
  overlay: string;
}

/** Dark theme = the VeltriX design system (src/theme). */
export const DARK_THEME: ConverterTheme = {
  background: colors.background,
  surface: colors.surface,
  surfaceAlt: colors.surfaceElevated,
  border: colors.border,
  text: colors.textPrimary,
  textSecondary: colors.textSecondary,
  textMuted: colors.textTertiary,
  accent: colors.accent,
  accentText: colors.textOnAccent,
  danger: colors.negative,
  dangerSurface: colors.negativeMuted,
  warning: colors.warning,
  warningSurface: colors.warningMuted,
  overlay: colors.overlay,
};

export const LIGHT_THEME: ConverterTheme = {
  background: '#F4F6FB',
  surface: '#FFFFFF',
  surfaceAlt: '#EBEFF8',
  border: '#DCE2F0',
  text: '#10162B',
  textSecondary: '#51597A',
  textMuted: '#8189A5',
  accent: '#2F6FEB',
  accentText: '#FFFFFF',
  danger: '#C92A2A',
  dangerSurface: '#FDECEC',
  warning: '#9A6200',
  warningSurface: '#FFF3DC',
  overlay: 'rgba(16,22,43,0.35)',
};

export function resolveTheme(
  scheme: 'light' | 'dark' | null | undefined,
  override?: Partial<ConverterTheme>,
): ConverterTheme {
  const base = scheme === 'light' ? LIGHT_THEME : DARK_THEME; // VeltriX is dark-only: callers pass 'dark'
  return override ? { ...base, ...override } : base;
}
