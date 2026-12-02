import { type ReactNode, useMemo, useRef } from 'react';
import { Animated, PanResponder, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';

import { colors, radius, spacing } from '../theme';
import { useReduceMotion } from './motion';

export function SwipeSheet({ children, onDismiss, style, testID }: {
  children: ReactNode;
  onDismiss: () => void;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}) {
  const offset = useRef(new Animated.Value(0)).current;
  const reduceMotion = useReduceMotion();
  const dismiss = useRef(onDismiss);
  dismiss.current = onDismiss;

  const gesture = useMemo(() => {
    const reset = () => {
      if (reduceMotion) {
        offset.setValue(0);
        return;
      }
      Animated.spring(offset, { toValue: 0, stiffness: 280, damping: 26, mass: 0.8, useNativeDriver: true }).start();
    };
    return PanResponder.create({
      onMoveShouldSetPanResponder: (_event, { dx, dy }) => dy > Math.max(6, Math.abs(dx)),
      onPanResponderMove: (_event, { dy }) => offset.setValue(Math.max(0, dy)),
      onPanResponderRelease: (_event, { dy, vy }) => {
        if (dy > 96 || (dy > 32 && vy > 1)) {
          offset.setValue(0);
          dismiss.current();
        } else {
          reset();
        }
      },
      onPanResponderTerminate: reset,
    });
  }, [offset, reduceMotion]);

  return (
    <Animated.View style={[style, { transform: [{ translateY: offset }] }]} testID={testID} accessibilityViewIsModal>
      <View style={styles.handle} {...gesture.panHandlers}>
        <View style={styles.grip} />
      </View>
      {children}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  handle: { width: '100%', minHeight: 24, marginTop: -spacing.xs, alignItems: 'center', justifyContent: 'center' },
  grip: { width: 36, height: 4, borderRadius: radius.pill, backgroundColor: colors.textDisabled },
});
