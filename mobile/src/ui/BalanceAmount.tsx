import { useEffect, useRef } from 'react';
import { Animated, StyleSheet, Text } from 'react-native';

import { colors, numeric, typography } from '../theme';
import { useReduceMotion } from './motion';

export function BalanceAmount({ value, hidden }: { value: string; hidden: boolean }) {
  const scale = useRef(new Animated.Value(1)).current;
  const previous = useRef(value);
  const reduceMotion = useReduceMotion();

  useEffect(() => {
    const changed = previous.current !== value;
    previous.current = value;
    if (hidden || reduceMotion) {
      scale.setValue(1);
      return;
    }
    if (!changed) return;
    scale.setValue(0.985);
    const animation = Animated.spring(scale, {
      toValue: 1,
      stiffness: 270,
      damping: 24,
      mass: 0.8,
      isInteraction: false,
      useNativeDriver: true,
    });
    animation.start();
    return () => animation.stop();
  }, [value, hidden, reduceMotion, scale]);

  return (
    <Animated.View style={{ transform: [{ scale }] }}>
      <Text style={[styles.amount, numeric]} numberOfLines={1} adjustsFontSizeToFit accessibilityLabel={hidden ? 'Сумма скрыта' : undefined}>
        {hidden ? '••••••' : value}
      </Text>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  amount: { ...typography.hero, color: colors.textPrimary },
});
