import { useEffect, useState } from 'react';
import { Alert, Modal, Platform, Pressable, StyleSheet, Text, View } from 'react-native';

import { isWebsite } from '../api/config';
import { colors, elevation, radius, spacing, typography } from '../theme';
import { useReduceMotion } from './motion';

export interface DialogButton {
  readonly text: string;
  readonly style?: 'default' | 'cancel' | 'destructive';
  readonly onPress?: () => void;
}

interface Pending {
  readonly title: string;
  readonly message?: string;
  readonly buttons: readonly DialogButton[];
}

let current: Pending | null = null;
const listeners = new Set<(p: Pending | null) => void>();
const publish = (next: Pending | null) => {
  current = next;
  for (const l of listeners) l(next);
};

/**
 * Same signature as Alert.alert. On Android/iOS: the system alert (HIG: alerts for confirmations).
 * On the website react-native-web's Alert.alert does NOTHING, so confirmations would silently never
 * happen; there the in-app dialog below is shown instead.
 */
export function showAlert(title: string, message?: string, buttons: readonly DialogButton[] = [{ text: 'OK' }]): void {
  if (Platform.OS !== 'web' || !isWebsite) {
    Alert.alert(title, message, buttons as DialogButton[]);
    return;
  }
  publish({ title, ...(message !== undefined ? { message } : {}), buttons: buttons.length === 0 ? [{ text: 'OK' }] : buttons });
}

/** Mounted once at the root. Renders the website dialog; Esc = the cancel button. */
export function DialogHost() {
  const reduceMotion = useReduceMotion();
  const [pending, setPending] = useState<Pending | null>(current);
  useEffect(() => {
    listeners.add(setPending);
    return () => {
      listeners.delete(setPending);
    };
  }, []);
  const choose = (button: DialogButton | undefined) => {
    publish(null);
    button?.onPress?.();
  };
  const cancel = pending?.buttons.find((b) => b.style === 'cancel');
  useEffect(() => {
    if (pending === null || Platform.OS !== 'web') return;
    const target = globalThis as unknown as { addEventListener?: (t: string, f: (e: { key: string }) => void) => void; removeEventListener?: (t: string, f: (e: { key: string }) => void) => void };
    const onKey = (e: { key: string }) => {
      if (e.key === 'Escape') {
        publish(null);
        cancel?.onPress?.();
      }
    };
    target.addEventListener?.('keydown', onKey);
    return () => target.removeEventListener?.('keydown', onKey);
  }, [pending, cancel]);
  if (pending === null) return null;
  return (
    <Modal transparent visible animationType={reduceMotion ? 'none' : 'fade'} onRequestClose={() => choose(cancel)}>
      <View style={styles.backdrop}>
        <View style={styles.box} accessibilityRole="alert" aria-modal role="alertdialog" aria-label={pending.title}>
          <Text style={[typography.heading, styles.title]}>{pending.title}</Text>
          {pending.message !== undefined ? <Text style={[typography.body, styles.message]}>{pending.message}</Text> : null}
          <View style={styles.buttons}>
            {pending.buttons.map((b, i) => {
              const primary = b.style !== 'cancel' && i === pending.buttons.length - 1;
              return (
                <Pressable
                  key={`${b.text}-${i}`}
                  accessibilityRole="button"
                  onPress={() => choose(b)}
                  style={({ pressed }) => [styles.button, primary && (b.style === 'destructive' ? styles.danger : styles.primary), pressed && styles.pressed]}
                >
                  <Text style={[typography.bodyStrong, { color: primary ? (b.style === 'destructive' ? colors.negative : colors.onSheet) : colors.textPrimary }]}>{b.text}</Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: colors.overlay, alignItems: 'center', justifyContent: 'center', padding: spacing.lg },
  box: { width: '100%', maxWidth: 420, gap: spacing.md, padding: spacing.xl, borderRadius: radius.xl, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.hairlineStrong, boxShadow: elevation.raised },
  title: { color: colors.textPrimary },
  message: { color: colors.textSecondary },
  buttons: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'flex-end', gap: spacing.sm, marginTop: spacing.sm },
  button: { minHeight: 44, minWidth: 96, paddingHorizontal: spacing.lg, borderRadius: radius.pill, borderWidth: 1, borderColor: colors.hairlineStrong, backgroundColor: colors.surfaceElevated, alignItems: 'center', justifyContent: 'center' },
  primary: { backgroundColor: colors.sheet, borderColor: colors.sheet },
  danger: { backgroundColor: colors.dangerSheet, borderColor: colors.dangerBorder },
  pressed: { transform: [{ scale: 0.97 }], opacity: 0.9 },
});
