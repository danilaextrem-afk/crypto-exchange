import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { ReactNode, useEffect, useRef, useState } from 'react';
import { Animated, Keyboard, Platform, Pressable, StyleProp, StyleSheet, Text, View, ViewStyle } from 'react-native';

import { ScreenHeader } from '../components';
import { colors, radius, sizes, spacing, typography } from '../theme';
import { IconButton, LimeSheet, sheetInk } from '../ui/kit';
import { useLayout } from '../ui/layout';
import { tapHaptic, useReduceMotion } from '../ui/motion';

/**
 * Building blocks of the AI sections in the app's single visual system (design v3 «Lime Sheet»):
 * a soft-lime context plate with black type, graphite panels, black status pills, round buttons,
 * lime-sheet primary buttons. Proportional UI type only; nothing here is monospaced.
 */

export type StripTone = 'live' | 'warn' | 'off' | 'idle';

const toneColor: Record<StripTone, string> = {
  live: colors.accent,
  warn: colors.warning,
  off: colors.negative,
  idle: colors.textTertiary,
};

/** Small black capsule with a status dot on a lime plate («AI online», «1/30 сегодня»). */
export function StatusPill({ label, tone = 'idle', dot = false, onGraphite = false }: { label: string; tone?: StripTone; dot?: boolean; onGraphite?: boolean }) {
  return (
    <View style={[styles.statusPill, onGraphite && styles.statusPillGraphite]}>
      {dot ? <View style={[styles.dot, { backgroundColor: toneColor[tone] }]} /> : null}
      <Text numberOfLines={1} style={[typography.caption, styles.statusText, { color: tone === 'idle' ? (onGraphite ? colors.textSecondary : colors.sheet) : toneColor[tone] }]}>
        {label}
      </Text>
    </View>
  );
}

/**
 * The context plate under the header: what state the AI is in, today's usage and the model
 * (the honest «Локальная имитация» label), plus whatever the screen adds (what the assistant sees).
 */
export function TerminalStrip({ tone, cells, accessibilityLabel, children }: { tone: StripTone; cells: readonly string[]; accessibilityLabel?: string; children?: ReactNode }) {
  const { desktop } = useLayout();
  return (
    <LimeSheet dark={desktop} style={desktop ? styles.plateDesk : styles.plate}>
      <View style={styles.pills} accessibilityRole="summary" accessibilityLabel={accessibilityLabel ?? cells.join(', ')}>
        {cells.map((cell, i) => (
          <StatusPill key={`${i}-${cell}`} label={cell} tone={i === 0 ? tone : 'idle'} dot={i === 0} onGraphite={desktop} />
        ))}
      </View>
      {children}
    </LimeSheet>
  );
}

/** Small caps label (sans, tracked). */
export function Mono({ children, color = colors.textTertiary, style }: { children: ReactNode; color?: string; style?: object }) {
  return <Text style={[typography.label, { color }, style]}>{children}</Text>;
}

/** A large rounded graphite panel: the container of answers, diagnostics, tickets, articles. */
export function Plate({ children, style }: { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  return <View style={[styles.plateGraphite, style]}>{children}</View>;
}

/** Primary action: lime-sheet pill with black type (the plain #C6FF00 button is not used here). */
export function LimeButton({ label, onPress, disabled = false, style }: { label: string; onPress: () => void; disabled?: boolean; style?: StyleProp<ViewStyle> }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPressIn={() => tapHaptic('light')}
      onPress={onPress}
      style={({ pressed }) => [styles.limeButton, pressed && styles.limePressed, disabled && styles.limeOff, style]}
    >
      <Text style={[typography.bodyStrong, { color: colors.onSheet }]}>{label}</Text>
    </Pressable>
  );
}

/** Phone header: round back button, large bold title, round actions. On a computer the shell header stays. */
export function AiHeader({ title, subtitle, onBack, right }: { title: string; subtitle?: string; onBack: () => void; right?: ReactNode }) {
  const { desktop } = useLayout();
  if (desktop) return <ScreenHeader title={title} {...(subtitle !== undefined ? { subtitle } : {})} onBack={onBack} />;
  return (
    <View style={styles.header}>
      <IconButton icon="arrow-back" label="Назад" onPress={onBack} />
      <Text accessibilityRole="header" numberOfLines={1} style={[typography.title, styles.headerTitle]}>
        {title}
      </Text>
      {right !== undefined ? <View style={styles.headerRight}>{right}</View> : null}
    </View>
  );
}

export { sheetInk };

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
  statusPill: { flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: colors.onSheet, borderRadius: radius.pill, paddingHorizontal: spacing.md, paddingVertical: 5, flexShrink: 1 },
  statusPillGraphite: { backgroundColor: colors.surfaceHigh },
  statusText: { fontWeight: '700', flexShrink: 1 },
  pills: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
  plate: { marginHorizontal: sizes.screenPadding, marginBottom: spacing.sm, padding: spacing.md, gap: spacing.sm },
  plateDesk: { marginHorizontal: spacing.md, marginTop: spacing.sm, padding: spacing.md, gap: spacing.sm },
  plateGraphite: { backgroundColor: colors.surface, borderRadius: radius.xl, borderWidth: 1, borderColor: colors.hairlineStrong, padding: spacing.lg, gap: spacing.sm },
  limeButton: { minHeight: sizes.buttonHeight, borderRadius: radius.pill, backgroundColor: colors.sheet, alignItems: 'center', justifyContent: 'center', paddingHorizontal: spacing.xl },
  limePressed: { backgroundColor: colors.sheetPressed },
  limeOff: { opacity: 0.4 },
  header: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, paddingHorizontal: sizes.screenPadding, paddingTop: spacing.sm, paddingBottom: spacing.md },
  headerTitle: { flex: 1, color: colors.textPrimary },
  headerRight: { flexDirection: 'row', gap: spacing.sm },
  dot: { width: 7, height: 7, borderRadius: 4 },
  dots: { flexDirection: 'row', gap: 5, alignItems: 'center', height: 14 },
  typingDot: { width: 6, height: 6, borderRadius: 3 },
});
