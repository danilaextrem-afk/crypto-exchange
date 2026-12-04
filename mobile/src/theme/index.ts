export const brand = {
  name: 'VeltriX',
  shortName: 'VX',
  tagline: 'Рынок в реальном времени. Торговля — только DEMO.',
} as const;

/** VeltriX surfaces, brand and market colors. */
export const palette = {
  black: '#000000',
  ink: '#101114',
  graphite900: '#101114',
  graphite800: '#181A1F',
  graphite700: '#202229',
  graphite650: '#282B33',
  graphite600: '#31343D',
  graphite500: '#414550',
  graphite400: '#666B77',
  graphite300: '#969CA8',
  graphite200: '#BEC3CD',
  white: '#F5F6F8', // Ice White
  lime: '#C6FF00', // Neon Lime
  limePressed: '#ACDD00',
  mint: '#3BE0A1',
  coral: '#FF5F57',
  amber: '#FFB547',
  sky: '#7FB0FF',
} as const;

export const colors = {
  // Surfaces, darkest first
  background: palette.black,
  backgroundDeep: palette.black,
  surfaceSunken: palette.graphite900,
  surface: palette.graphite800,
  surfaceElevated: palette.graphite700,
  surfaceHigh: palette.graphite650,
  border: palette.graphite600,
  borderStrong: palette.graphite500,

  // Type
  textPrimary: palette.white,
  textSecondary: palette.graphite200,
  textTertiary: palette.graphite300,
  textDisabled: palette.graphite400,
  textOnAccent: palette.black,

  // Brand accent: actions and live state only
  accent: palette.lime,
  accentPressed: palette.limePressed,
  accentMuted: 'rgba(198, 255, 0, 0.12)',
  accentBorder: 'rgba(198, 255, 0, 0.38)',

  // Market semantics
  positive: palette.mint,
  positiveMuted: 'rgba(59, 224, 161, 0.13)',
  negative: palette.coral,
  negativeMuted: 'rgba(255, 95, 87, 0.13)',
  warning: palette.amber,
  warningMuted: 'rgba(255, 181, 71, 0.13)',
  info: palette.sky,
  infoMuted: 'rgba(127, 176, 255, 0.13)',

  overlay: 'rgba(0, 0, 0, 0.68)',

  sheet: palette.lime,
  sheetPressed: palette.limePressed,
  onSheet: palette.black,
  onSheetMuted: '#273000',
  onSheetLine: 'rgba(0, 0, 0, 0.28)',
  blackSheet: '#000000',
  sheetBorder: 'rgba(198, 255, 0, 0.18)',
  sheetSoft: 'rgba(198, 255, 0, 0.08)',
  dangerSheet: 'rgba(255, 95, 87, 0.12)',
  dangerBorder: 'rgba(255, 95, 87, 0.38)',

  // Translucent chrome and subtle surface boundaries.
  surfaceGlass: 'rgba(24, 26, 31, 0.88)',
  hairline: 'rgba(245, 246, 248, 0.07)',
  hairlineStrong: 'rgba(245, 246, 248, 0.12)',
  accentGlow: 'rgba(198, 255, 0, 0.32)',
  accentSoft: 'rgba(198, 255, 0, 0.06)',
  indicatorA: '#F5C451', // MA 7 — warm amber, never confused with up/down
  indicatorB: '#B18CFF', // MA 25 — violet
  indicatorC: '#5CC8FF', // EMA 20 — cyan
} as const;

/**
 * Gradients (expo-linear-gradient colour stops, top → bottom unless stated). Depth comes from light
 * falling on graphite, not from colour: panels are a hair lighter at the top.
 */
export const gradients = {
  panel: ['#1B1D22', '#181A1F'] as const,
  panelRaised: ['#23252C', '#181A1F'] as const,
  accent: ['#C6FF00', '#C6FF00', '#C6FF00'] as const,
  heroGlow: ['rgba(198, 255, 0, 0.06)', 'rgba(198, 255, 0, 0.0)'] as const,
  mintGlow: ['rgba(59, 224, 161, 0.06)', 'rgba(59, 224, 161, 0.0)'] as const,
  fadeDown: ['rgba(0, 0, 0, 0)', 'rgba(0, 0, 0, 1)'] as const,
} as const;

/** Shadows as CSS-style strings (React Native ≥ 0.76 boxShadow; the same string on the web). */
export const elevation = {
  panel: '0 1px 0 0 rgba(255, 255, 255, 0.035) inset, 0 18px 40px -18px rgba(0, 0, 0, 0.65)',
  raised: '0 1px 0 0 rgba(255, 255, 255, 0.05) inset, 0 24px 60px -24px rgba(0, 0, 0, 0.8)',
  glow: '0 0 0 1px rgba(198, 255, 0, 0.15)',
  glowSoft: '0 0 0 1px rgba(198, 255, 0, 0.10)',
} as const;

/** 4 px grid. */
export const spacing = {
  xxs: 2,
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
  xxl: 32,
  xxxl: 48,
} as const;

export const radius = {
  sm: 8,
  md: 12,
  lg: 18,
  xl: 26,
  xxl: 32,
  pill: 999,
} as const;

type FontWeight = '400' | '500' | '600' | '700' | '800';

interface TextVariant {
  readonly fontSize: number;
  readonly lineHeight: number;
  readonly fontWeight: FontWeight;
  readonly letterSpacing?: number;
  readonly textTransform?: 'uppercase';
}

/** System font with a compact hierarchy for financial data. */
export const typography = {
  hero: { fontSize: 46, lineHeight: 52, fontWeight: '600', letterSpacing: -1.8 },
  display: { fontSize: 32, lineHeight: 38, fontWeight: '600', letterSpacing: -1 },
  title: { fontSize: 24, lineHeight: 30, fontWeight: '700', letterSpacing: -0.6 },
  heading: { fontSize: 17, lineHeight: 22, fontWeight: '700', letterSpacing: -0.2 },
  body: { fontSize: 15, lineHeight: 22, fontWeight: '400' },
  bodyStrong: { fontSize: 15, lineHeight: 22, fontWeight: '600' },
  caption: { fontSize: 13, lineHeight: 18, fontWeight: '400' },
  label: { fontSize: 11, lineHeight: 14, fontWeight: '700', letterSpacing: 0.45 },
  micro: { fontSize: 10, lineHeight: 12, fontWeight: '700', letterSpacing: 0.45, textTransform: 'uppercase' },
  kpi: { fontSize: 26, lineHeight: 30, fontWeight: '800', letterSpacing: -0.6 },
  tableHead: { fontSize: 11, lineHeight: 14, fontWeight: '600', letterSpacing: 0.4 },
  tableCell: { fontSize: 13, lineHeight: 18, fontWeight: '500' },
  mono: { fontSize: 13, lineHeight: 18, fontWeight: '600', letterSpacing: 0.2 },
} as const satisfies Record<string, TextVariant>;

/** Use on every number that can change, so digits do not jump. */
export const numeric = { fontVariant: ['tabular-nums'] as 'tabular-nums'[] };

export const sizes = {
  touchTarget: 48,
  buttonHeight: 54,
  inputHeight: 54,
  tabBarHeight: 64,
  coinIcon: 40,
  screenPadding: spacing.lg,
} as const;

/** Animation durations, ms. */
export const motion = {
  fast: 120,
  normal: 220,
  slow: 380,
} as const;

export const theme = {
  brand,
  palette,
  colors,
  spacing,
  radius,
  typography,
  numeric,
  sizes,
  motion,
  gradients,
  elevation,
} as const;

export type Theme = typeof theme;
export type ColorName = keyof typeof colors;
export type SpacingName = keyof typeof spacing;
export type TextVariantName = keyof typeof typography;
