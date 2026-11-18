import { useRef } from 'react';
import { ActivityIndicator, Animated, Pressable, StyleProp, StyleSheet, Text, ViewStyle } from 'react-native';

import { colors, radius, sizes, spacing, typography } from '../theme';
import { tapHaptic, useReduceMotion } from '../ui/motion';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';

interface ButtonProps {
  label: string;
  onPress: () => void;
  variant?: ButtonVariant;
  disabled?: boolean;
  /** While true the button ignores presses and shows a spinner. */
  loading?: boolean;
  compact?: boolean;
  style?: StyleProp<ViewStyle>;
  /** What a screen reader says; defaults to the label (set it when the label is only a symbol). */
  accessibilityLabel?: string;
  accessibilityHint?: string;
  testID?: string;
}

const LOOK: Record<ButtonVariant, { bg: string; border: string; fg: string; pressed: string }> = {
  primary: { bg: colors.sheet, border: colors.sheet, fg: colors.onSheet, pressed: colors.sheetPressed },
  secondary: { bg: colors.surfaceElevated, border: colors.hairlineStrong, fg: colors.textPrimary, pressed: colors.surfaceHigh },
  ghost: { bg: 'transparent', border: 'transparent', fg: colors.textPrimary, pressed: colors.surfaceElevated },
  danger: { bg: colors.dangerSheet, border: colors.dangerBorder, fg: colors.negative, pressed: 'rgba(255, 95, 87, 0.22)' },
};

/** Spring, not a timed curve: it starts from the current scale, so a quick second tap is never queued. */
const SPRING = { damping: 18, stiffness: 220, mass: 1, useNativeDriver: true } as const;
/** Compact buttons are 36 pt tall; the touch area is extended to 44 pt (HIG → Accessibility → Buttons and controls). */
const COMPACT_SLOP = { top: 4, bottom: 4, left: 0, right: 0 };

/** Primary = soft-lime sheet pill with black type: the one action that matters on a screen. */
export function Button({ label, onPress, variant = 'primary', disabled = false, loading = false, compact = false, style, accessibilityLabel, accessibilityHint, testID }: ButtonProps) {
  const isDisabled = disabled || loading;
  const look = LOOK[variant];
  const scale = useRef(new Animated.Value(1)).current;
  const reduceMotion = useReduceMotion();

  const pressIn = () => {
    // Feedback at the moment of touch: the button sinks and, for the main actions, a light tap.
    if (!reduceMotion) Animated.spring(scale, { ...SPRING, toValue: 0.97 }).start();
    if (variant === 'primary' || variant === 'danger') tapHaptic('light');
  };
  const pressOut = () => {
    if (!reduceMotion) Animated.spring(scale, { ...SPRING, toValue: 1 }).start();
  };

  return (
    <Animated.View style={[{ transform: [{ scale }] }, style]}>
      <Pressable
        testID={testID}
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel ?? label}
        accessibilityHint={accessibilityHint}
        accessibilityState={{ disabled: isDisabled, busy: loading }}
        disabled={isDisabled}
        onPress={onPress}
        onPressIn={pressIn}
        onPressOut={pressOut}
        hitSlop={compact ? COMPACT_SLOP : undefined}
        style={({ pressed }) => [
          styles.base,
          compact && styles.compact,
          { backgroundColor: pressed ? look.pressed : look.bg, borderColor: look.border },
          isDisabled && !loading && (variant === 'primary' ? styles.disabledPrimary : styles.disabled),
        ]}
      >
        {loading ? (
          <ActivityIndicator color={look.fg} />
        ) : (
          <Text style={[compact ? typography.caption : typography.bodyStrong, styles.text, { color: isDisabled && !loading && variant === 'primary' ? colors.textDisabled : look.fg }]}>{label}</Text>
        )}
      </Pressable>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  base: {
    minHeight: sizes.buttonHeight,
    borderRadius: radius.pill,
    borderWidth: 1,
    paddingHorizontal: spacing.xl,
    alignItems: 'center',
    justifyContent: 'center',
  },
  compact: { minHeight: 36, paddingHorizontal: spacing.lg },
  text: { fontWeight: '700' },
  disabled: { opacity: 0.45 },
  // A disabled main action is graphite, never a faded (olive) lime.
  disabledPrimary: { backgroundColor: colors.surfaceHigh, borderColor: colors.hairlineStrong },
});
