/**
 * VeltriX design system — «Future Finance».
 *
 * The single source of design values. Every module theme (dashboard, portfolio, price alerts,
 * converter) derives from these tokens, so the whole app changes from one place.
 *
 * Principles:
 *  - near-black base and graphite layers; depth comes from 1 px hairlines, not shadows;
 *  - white type with a strict hierarchy; numbers are tabular and the fraction part is dimmed;
 *  - electric lime is reserved for ACTION and LIVE state (primary buttons, active tab, live dot).
 *    It is never used for "price up": growth has its own mint colour, so lime never reads as P&L;
 *  - labels are small, uppercase, widely tracked: the "terminal" voice of the brand.
 */

export const brand = {
  name: 'VeltriX',
  shortName: 'VX',
  tagline: 'Рынок в реальном времени. Торговля — только DEMO.',
} as const;

/**
 * Brand palette (approved, do not change): Neon Lime #C6FF00, Obsidian Black #080A0A,
 * Graphite #171B1B, Ice White #F4F6F2. The other neutrals are steps between them with the same
 * cool-green tint; market colours stay separate from the brand lime.
 */
export const palette = {
  black: '#040606',
  ink: '#080A0A', // Obsidian Black
  graphite900: '#111414',
  graphite800: '#171B1B', // Graphite
  graphite700: '#1E2323',
  graphite650: '#252B2B',
  graphite600: '#2C3333',
  graphite500: '#3B4343',
  graphite400: '#5A6362',
  graphite300: '#828B89',
  graphite200: '#ACB3B0',
  white: '#F4F6F2', // Ice White
  lime: '#C6FF00', // Neon Lime
  limePressed: '#ACDD00',
  mint: '#3BE0A1',
  coral: '#FF5F57',
  amber: '#FFB547',
  sky: '#7FB0FF',
} as const;

export const colors = {
  // Surfaces, darkest first
  background: palette.ink,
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
  textOnAccent: palette.ink,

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

  overlay: 'rgba(4, 6, 6, 0.76)',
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

/** System font. Display sizes are tight and heavy; labels are the uppercase "terminal" voice. */
export const typography = {
  hero: { fontSize: 44, lineHeight: 48, fontWeight: '800', letterSpacing: -1.6 },
  display: { fontSize: 32, lineHeight: 38, fontWeight: '800', letterSpacing: -1 },
  title: { fontSize: 24, lineHeight: 30, fontWeight: '800', letterSpacing: -0.6 },
  heading: { fontSize: 17, lineHeight: 22, fontWeight: '700', letterSpacing: -0.2 },
  body: { fontSize: 15, lineHeight: 22, fontWeight: '400' },
  bodyStrong: { fontSize: 15, lineHeight: 22, fontWeight: '600' },
  caption: { fontSize: 13, lineHeight: 18, fontWeight: '400' },
  label: { fontSize: 11, lineHeight: 14, fontWeight: '700', letterSpacing: 1.2, textTransform: 'uppercase' },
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
} as const;

export type Theme = typeof theme;
export type ColorName = keyof typeof colors;
export type SpacingName = keyof typeof spacing;
export type TextVariantName = keyof typeof typography;
