import * as Haptics from 'expo-haptics';
import { useEffect, useState } from 'react';
import { AccessibilityInfo, Platform } from 'react-native';

/**
 * «Reduce Motion» (iOS) / «Remove animations» (Android): looping decorative animations stop and
 * show a static state instead. HIG → Motion: «Make motion optional».
 */
export function useReduceMotion(): boolean {
  const [reduce, setReduce] = useState(() => Platform.OS === 'web' && globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true);
  useEffect(() => {
    if (Platform.OS === 'web') {
      const query = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)');
      const onChange = (event: { matches: boolean }) => setReduce(event.matches);
      query?.addEventListener('change', onChange);
      return () => query?.removeEventListener('change', onChange);
    }
    let alive = true;
    AccessibilityInfo.isReduceMotionEnabled()
      .then((value) => {
        if (alive) setReduce(value);
      })
      .catch(() => undefined);
    const sub = AccessibilityInfo.addEventListener('reduceMotionChanged', setReduce);
    return () => {
      alive = false;
      sub.remove();
    };
  }, []);
  return reduce;
}

/**
 * A light tap at the moment of touch (pressIn), not after release: the control answers the finger
 * immediately. Never throws: devices without a haptic engine simply stay silent.
 */
export function tapHaptic(kind: 'light' | 'medium' = 'light'): void {
  Haptics.impactAsync(kind === 'light' ? Haptics.ImpactFeedbackStyle.Light : Haptics.ImpactFeedbackStyle.Medium).catch(() => undefined);
}
