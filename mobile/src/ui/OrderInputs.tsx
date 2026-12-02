import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { useState } from 'react';
import { Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import type { TextInputProps } from 'react-native';

import { colors, numeric, radius, spacing, typography } from '../theme';
import { tapHaptic } from './motion';

export { applyKey } from './numpadModel';

/**
 * Order field of the phone terminal (design v3, owner's reference): one dark capsule — the name on
 * the left, the number and its unit on the right. With `keypad` the phone keyboard does not open:
 * the VeltriX numpad under the price takes the input instead.
 */
export function InlineField({
  label,
  unit,
  accessibilityLabel,
  error,
  hint,
  keypad = false,
  active = false,
  onActivate,
  ...input
}: Omit<TextInputProps, 'style'> & { label: string; unit: string; accessibilityLabel: string; error?: string | null; hint?: string; keypad?: boolean; active?: boolean; onActivate?: () => void }) {
  const [focused, setFocused] = useState(false);
  const on = focused || active;
  return (
    <View style={styles.wrap}>
      <Pressable onPress={onActivate} style={[styles.field, on && styles.fieldOn, error ? styles.fieldError : null]}>
        <Text style={[typography.body, styles.label]}>{label}</Text>
        <TextInput
          placeholderTextColor={colors.textTertiary}
          selectionColor={colors.sheet}
          {...input}
          accessibilityLabel={accessibilityLabel}
          // The VeltriX numpad replaces the system keyboard on phones (it still types on a computer).
          showSoftInputOnFocus={!keypad}
          inputMode={keypad && Platform.OS !== 'web' ? 'none' : 'decimal'}
          onFocus={(e) => {
            setFocused(true);
            onActivate?.();
            input.onFocus?.(e);
          }}
          onBlur={(e) => {
            setFocused(false);
            input.onBlur?.(e);
          }}
          style={[typography.bodyStrong, numeric, styles.input]}
        />
        <Text style={[typography.bodyStrong, styles.unit]}>{unit}</Text>
      </Pressable>
      {error ? <Text style={[typography.caption, styles.error]}>{error}</Text> : hint ? <Text style={[typography.caption, styles.hint]}>{hint}</Text> : null}
    </View>
  );
}

const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'back', '0', ','] as const;

/** The VeltriX numpad: big lime digits on black, as in the owner's reference. */
export function Numpad({ onKey, onDone, target, value, placeholder }: { onKey: (key: string) => void; onDone: () => void; target: string; value?: string; placeholder?: string }) {
  return (
    <View style={styles.pad} accessibilityLabel={`Цифровая клавиатура: ${target}`}>
      <View style={styles.padHead}>
        <View style={styles.padTarget}>
          <Text style={[typography.micro, styles.padTitle]}>{target}</Text>
          {value !== undefined ? (
            // The value being typed, right above the keys: the field itself may be scrolled off a small phone.
            <Text accessibilityLiveRegion="polite" numberOfLines={1} style={[styles.padValue, value === '' && styles.padValueEmpty]}>
              {value === '' ? (placeholder ?? '0') : value}
            </Text>
          ) : null}
        </View>
        <Pressable accessibilityRole="button" accessibilityLabel="Готово, скрыть клавиатуру" onPress={onDone} hitSlop={10} style={styles.done}>
          <Text style={[typography.label, styles.doneText]}>Готово</Text>
        </Pressable>
      </View>
      <View style={styles.grid}>
        {KEYS.map((key) => (
          <Pressable
            key={key}
            accessibilityRole="button"
            accessibilityLabel={key === 'back' ? 'Стереть' : key === ',' ? 'Запятая' : `Цифра ${key}`}
            testID={key === 'back' ? 'numpad-back' : key === ',' ? 'numpad-comma' : `numpad-${key}`}
            onPressIn={() => tapHaptic('light')}
            onPress={() => onKey(key)}
            style={({ pressed }) => [styles.key, pressed && styles.keyPressed]}
          >
            {key === 'back' ? <MaterialIcons name="chevron-left" size={30} color={colors.sheet} /> : <Text style={styles.keyText}>{key}</Text>}
          </Pressable>
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { marginBottom: spacing.md },
  field: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 56, paddingHorizontal: spacing.lg, borderRadius: radius.lg, backgroundColor: colors.surfaceElevated, borderWidth: 1, borderColor: 'transparent' },
  fieldOn: { borderColor: 'rgba(210, 245, 160, 0.7)' },
  fieldError: { borderColor: colors.negative },
  label: { color: colors.textSecondary },
  input: { flex: 1, color: colors.textPrimary, textAlign: 'right', paddingVertical: spacing.md, minWidth: 0 },
  unit: { color: colors.textPrimary },
  error: { color: colors.negative, marginTop: spacing.xs, marginLeft: spacing.sm },
  hint: { color: colors.textTertiary, marginTop: spacing.xs, marginLeft: spacing.sm },
  pad: { backgroundColor: colors.background, borderRadius: radius.xxl, padding: spacing.lg, gap: spacing.sm, borderWidth: 1, borderColor: colors.hairline },
  padHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  padTitle: { color: colors.textTertiary },
  padTarget: { flex: 1, minWidth: 0, gap: 2 },
  padValue: { color: colors.sheet, fontSize: 28, fontWeight: '700', fontVariant: ['tabular-nums'] },
  padValueEmpty: { color: colors.textTertiary },
  done: { paddingHorizontal: spacing.md, paddingVertical: spacing.xs, borderRadius: radius.pill, backgroundColor: colors.sheet },
  doneText: { color: colors.onSheet },
  grid: { flexDirection: 'row', flexWrap: 'wrap' },
  key: { width: '33.333%', height: 54, alignItems: 'center', justifyContent: 'center', borderRadius: radius.lg },
  keyPressed: { backgroundColor: colors.surface },
  keyText: { color: colors.sheet, fontSize: 28, fontWeight: '500', fontVariant: ['tabular-nums'] },
});
