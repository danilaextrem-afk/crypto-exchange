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
  // «Lime Sheet» (v3, mobile): a soft lime plate under black type, as in the owner's reference.
  limeSheet: '#D2F5A0',
  limeSheetPressed: '#C2EA8A',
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

  // Lime sheets (design v3): hero plates in soft lime with near-black type; black sheets below them.
  sheet: palette.limeSheet,
  sheetPressed: palette.limeSheetPressed,
  onSheet: '#0A0D0A',
  onSheetMuted: 'rgba(10, 13, 10, 0.62)',
  onSheetLine: 'rgba(10, 13, 10, 0.85)',
  blackSheet: '#000000',
  sheetBorder: 'rgba(210, 245, 160, 0.30)',
  sheetSoft: 'rgba(210, 245, 160, 0.12)',
  dangerSheet: 'rgba(255, 95, 87, 0.12)',
  dangerBorder: 'rgba(255, 95, 87, 0.38)',

  // Design system v2 («Obsidian Terminal»): glass, soft hairlines and the lime glow.
  surfaceGlass: 'rgba(23, 27, 27, 0.78)',
  hairline: 'rgba(244, 246, 242, 0.07)',
  hairlineStrong: 'rgba(244, 246, 242, 0.12)',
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
  panel: ['#1B2020', '#141818'] as const,
  panelRaised: ['#232929', '#191D1D'] as const,
  accent: ['#DAFF4F', '#C6FF00', '#A8E600'] as const,
  heroGlow: ['rgba(198, 255, 0, 0.20)', 'rgba(198, 255, 0, 0.0)'] as const,
  mintGlow: ['rgba(59, 224, 161, 0.14)', 'rgba(59, 224, 161, 0.0)'] as const,
  fadeDown: ['rgba(8, 10, 10, 0)', 'rgba(8, 10, 10, 1)'] as const,
} as const;

/** Shadows as CSS-style strings (React Native ≥ 0.76 boxShadow; the same string on the web). */
export const elevation = {
  panel: '0 1px 0 0 rgba(255, 255, 255, 0.035) inset, 0 18px 40px -18px rgba(0, 0, 0, 0.65)',
  raised: '0 1px 0 0 rgba(255, 255, 255, 0.05) inset, 0 24px 60px -24px rgba(0, 0, 0, 0.8)',
  glow: '0 0 0 1px rgba(198, 255, 0, 0.35), 0 8px 28px -6px rgba(198, 255, 0, 0.45)',
  glowSoft: '0 0 32px -8px rgba(198, 255, 0, 0.35)',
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
  micro: { fontSize: 10, lineHeight: 12, fontWeight: '700', letterSpacing: 0.9, textTransform: 'uppercase' },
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
