import { useEffect, useRef } from 'react';
import { Animated, StyleSheet, Text, View } from 'react-native';

import { colors, radius, sizes, spacing, typography } from '../theme';
import { useReduceMotion } from '../ui/motion';

interface LoadingStateProps {
  message?: string;
  /** Skeleton rows instead of a spinner: the layout of the coming content is visible at once. */
  rows?: number;
}

/**
 * Loading: a calm skeleton of the content that is coming (HIG: show something immediately, avoid a
 * lone spinner), breathing slowly; still with Reduce Motion. The message says what is loading.
 */
export function LoadingState({ message = 'Загружаем данные…', rows = 3 }: LoadingStateProps) {
  const reduceMotion = useReduceMotion();
  const pulse = useRef(new Animated.Value(0.5)).current;
  useEffect(() => {
    if (reduceMotion) return;
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: 1, duration: 750, useNativeDriver: true }),
        Animated.timing(pulse, { toValue: 0.5, duration: 750, useNativeDriver: true }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [pulse, reduceMotion]);
  return (
    <View accessibilityRole="progressbar" accessibilityLabel={message} style={styles.container}>
      <Animated.View style={[styles.rows, { opacity: pulse }]}>
        {Array.from({ length: rows }, (_, i) => (
          <View key={i} style={styles.row}>
            <View style={styles.circle} />
            <View style={styles.lines}>
              <View style={[styles.line, { width: `${70 - i * 12}%` }]} />
              <View style={[styles.line, styles.lineShort]} />
            </View>
          </View>
        ))}
      </Animated.View>
      <Text style={[typography.caption, styles.message]}>{message}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { padding: sizes.screenPadding, gap: spacing.md },
  rows: { gap: spacing.md },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, padding: spacing.md, borderRadius: radius.lg, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.hairline },
  circle: { width: 32, height: 32, borderRadius: 16, backgroundColor: colors.surfaceHigh },
  lines: { flex: 1, gap: spacing.sm },
  line: { height: 10, borderRadius: radius.pill, backgroundColor: colors.surfaceHigh },
  lineShort: { width: '35%', height: 8, backgroundColor: colors.surfaceElevated },
  message: { color: colors.textSecondary, textAlign: 'center' },
});
