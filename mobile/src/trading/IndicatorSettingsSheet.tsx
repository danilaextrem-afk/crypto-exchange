import { useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { useReduceMotion } from '../ui/motion';
import { SwipeSheet } from '../ui/SwipeSheet';
import { colors, radius, spacing, typography } from '../theme';
import { Divider, TextField, ToggleRow } from '../ui/kit';
import { editParam, PARAM_SPECS } from './chartSettings';
import type { IndicatorParams } from './chartSettings';

const TOGGLES: readonly { id: string; title: string; params: readonly (keyof IndicatorParams)[] }[] = [
  { id: 'ma7', title: 'MA 1', params: ['ma7'] },
  { id: 'ma25', title: 'MA 2', params: ['ma25'] },
  { id: 'ema20', title: 'EMA', params: ['ema20'] },
  { id: 'bb', title: 'Полосы Боллинджера', params: ['bbPeriod', 'bbWidth'] },
  { id: 'vwap', title: 'VWAP (по дням UTC)', params: [] },
  { id: 'volume', title: 'Объём', params: [] },
  { id: 'rsi', title: 'RSI', params: ['rsiPeriod'] },
  { id: 'macd', title: 'MACD', params: ['macdFast', 'macdSlow', 'macdSignal'] },
  { id: 'stoch', title: 'Стохастик', params: ['stochK', 'stochSmooth', 'stochD'] },
];

/** Compact sheet: switch indicators on/off and edit their periods. A value is applied only when it passes the range check. */
export function IndicatorSettingsSheet({ visible, onClose, enabled, onToggle, params, onParams }: { visible: boolean; onClose: () => void; enabled: Record<string, boolean>; onToggle: (id: string) => void; params: IndicatorParams; onParams: (next: IndicatorParams) => void }) {
  const [drafts, setDrafts] = useState<Partial<Record<keyof IndicatorParams, string>>>({});
  const [errors, setErrors] = useState<Partial<Record<keyof IndicatorParams, string>>>({});
  const change = (key: keyof IndicatorParams, text: string) => {
    setDrafts((d) => ({ ...d, [key]: text }));
    const result = editParam(params, key, text);
    if (result.ok) {
      setErrors((e) => ({ ...e, [key]: undefined }));
      onParams(result.params);
    } else setErrors((e) => ({ ...e, [key]: result.message }));
  };
  // A field that is not being edited shows the stored value; an invalid draft stays visible with its error.
  const shown = (key: keyof IndicatorParams) => (errors[key] !== undefined ? (drafts[key] ?? String(params[key])) : String(params[key]));
  const reduceMotion = useReduceMotion();
  return (
    <Modal visible={visible} transparent animationType={reduceMotion ? 'none' : 'slide'} onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <Pressable style={styles.flex} onPress={onClose} accessibilityRole="button" accessibilityLabel="Закрыть настройки индикаторов" />
        <SwipeSheet style={styles.sheet} testID="indicator-settings" onDismiss={onClose}>
          <View style={styles.head}>
            <Text style={[typography.bodyStrong, styles.title]}>Индикаторы</Text>
            <Pressable accessibilityRole="button" accessibilityLabel="Готово" onPress={onClose} hitSlop={10}>
              <Text style={[typography.bodyStrong, styles.done]}>Готово</Text>
            </Pressable>
          </View>
          <ScrollView keyboardShouldPersistTaps="handled">
            {TOGGLES.map((t) => (
              <View key={t.id}>
                <ToggleRow title={t.title} value={t.id === 'volume' ? enabled.volume !== false : enabled[t.id] === true} onChange={() => onToggle(t.id)} />
                {enabled[t.id] === true || (t.id === 'volume' && enabled.volume !== false)
                  ? t.params.map((key) => {
                      const spec = PARAM_SPECS.find((p) => p.key === key);
                      return spec === undefined ? null : (
                        <TextField key={key} label={spec.label} value={shown(key)} onChangeText={(text) => change(key, text)} keyboardType="decimal-pad" error={errors[key] ?? null} hint={`От ${spec.min} до ${spec.max}`} />
                      );
                    })
                  : null}
                <Divider />
              </View>
            ))}
          </ScrollView>
        </SwipeSheet>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)' },
  flex: { flex: 1 },
  sheet: { maxHeight: '75%', backgroundColor: colors.surface, borderTopLeftRadius: radius.lg, borderTopRightRadius: radius.lg, padding: spacing.md },
  head: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingBottom: spacing.sm },
  title: { color: colors.textPrimary },
  done: { color: colors.accent },
});
