import { ReactNode, useEffect, useRef, useState } from 'react';
import { Animated, Keyboard, Platform, StyleSheet, Text, View } from 'react-native';

import { colors, sizes, spacing } from '../theme';
import { useReduceMotion } from '../ui/motion';

/**
 * Terminal-style building blocks of the AI sections (direction: institutional trading terminal +
 * neon lime): monospaced status lines and labels, thin accent rules, a quiet "working" indicator.
 * System monospace fonts only — nothing to bundle.
 */
export const MONO = Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' });

export type StripTone = 'live' | 'warn' | 'off' | 'idle';

const toneColor: Record<StripTone, string> = {
  live: colors.accent,
  warn: colors.warning,
  off: colors.negative,
  idle: colors.textTertiary,
};

/** One-line status bar under the header: ● AI ONLINE · MODEL · 3/30 TODAY. */
export function TerminalStrip({ tone, cells, accessibilityLabel }: { tone: StripTone; cells: readonly string[]; accessibilityLabel?: string }) {
  return (
    <View style={styles.strip} accessibilityRole="summary" accessibilityLabel={accessibilityLabel ?? cells.join(', ')}>
      <View style={[styles.dot, { backgroundColor: toneColor[tone] }]} />
      <Text numberOfLines={1} style={styles.stripText}>
        {cells.map((cell, i) => (
          <Text key={`${i}-${cell}`} style={i === 0 ? { color: toneColor[tone] } : undefined}>
            {i > 0 ? '  ·  ' : ''}
            {cell}
          </Text>
        ))}
      </Text>
    </View>
  );
}

/** Small monospaced caps label. */
export function Mono({ children, color = colors.textTertiary, style }: { children: ReactNode; color?: string; style?: object }) {
  return <Text style={[styles.mono, { color }, style]}>{children}</Text>;
}

/** Three dots that breathe while the AI prepares an answer. */
export function TypingDots({ color = colors.accent }: { color?: string }) {
  const values = useRef([0, 1, 2].map(() => new Animated.Value(0.25))).current;
  const reduceMotion = useReduceMotion();
  useEffect(() => {
    if (reduceMotion) {
      // Static dots: the «готовит ответ» text next to them carries the meaning.
      for (const value of values) value.setValue(0.8);
      return undefined;
    }
    const loops = values.map((value, i) =>
      Animated.loop(
        Animated.sequence([
          Animated.delay(i * 160),
          Animated.timing(value, { toValue: 1, duration: 360, useNativeDriver: true }),
          Animated.timing(value, { toValue: 0.25, duration: 360, useNativeDriver: true }),
          Animated.delay((2 - i) * 160),
        ]),
      ),
    );
    for (const loop of loops) loop.start();
    return () => {
      for (const loop of loops) loop.stop();
    };
  }, [values, reduceMotion]);
  return (
    <View style={styles.dots} accessibilityLabel="AI готовит ответ">
      {values.map((value, i) => (
        <Animated.View key={i} style={[styles.typingDot, { backgroundColor: color, opacity: value }]} />
      ))}
    </View>
  );
}

/** true while the software keyboard is open (the composer then drops its bottom inset). */
export function useKeyboardVisible(): boolean {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const show = Keyboard.addListener(Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow', () => setVisible(true));
    const hide = Keyboard.addListener(Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide', () => setVisible(false));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  return visible;
}

/** 24-hour local time, «14:05». */
export function clock(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

const styles = StyleSheet.create({
  strip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: sizes.screenPadding,
    paddingVertical: spacing.sm,
    backgroundColor: colors.backgroundDeep,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  dot: { width: 7, height: 7, borderRadius: 4 },
  stripText: { flex: 1, fontFamily: MONO, fontSize: 11, lineHeight: 14, letterSpacing: 0.6, color: colors.textSecondary, textTransform: 'uppercase' },
  mono: { fontFamily: MONO, fontSize: 11, lineHeight: 14, letterSpacing: 0.8, textTransform: 'uppercase' },
  dots: { flexDirection: 'row', gap: 5, alignItems: 'center', height: 14 },
  typingDot: { width: 6, height: 6, borderRadius: 3 },
});
