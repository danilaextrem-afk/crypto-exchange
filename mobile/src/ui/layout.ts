import { useWindowDimensions } from 'react-native';

/**
 * Responsive breakpoints shared by the website and the app (Phase 6).
 *  - phone  < 700 pt: one column, bottom tabs (the Android app);
 *  - tablet 700–1023: one wider column;
 *  - desktop ≥ 1024: side navigation, centred content, two-column trading terminal.
 */
export const BREAKPOINT_TABLET = 700;
export const BREAKPOINT_DESKTOP = 1024;
/** Comfortable reading width for lists and forms (≈ 75 characters of body text at 15 pt). */
export const READABLE_WIDTH = 960;
/** Wide screens with a terminal: chart + book on the left, order panel on the right. */
export const TERMINAL_WIDTH = 1440;

export type LayoutSize = 'phone' | 'tablet' | 'desktop';

export function layoutFor(width: number): LayoutSize {
  if (width >= BREAKPOINT_DESKTOP) return 'desktop';
  if (width >= BREAKPOINT_TABLET) return 'tablet';
  return 'phone';
}

export function useLayout(): { size: LayoutSize; width: number; desktop: boolean } {
  const { width } = useWindowDimensions();
  const size = layoutFor(width);
  return { size, width, desktop: size === 'desktop' };
}

/** Style for scroll content: full width on phones, a centred column on larger screens. */
export const readable = { width: '100%', maxWidth: READABLE_WIDTH, alignSelf: 'center' } as const;
