import React from 'react';
import type { ReactNode } from 'react';
import { StyleSheet, Text, useWindowDimensions, View } from 'react-native';

import type { ConverterTheme } from '../theme/converterTheme';

interface Props {
  /** «Отдаёте» / «Получаете». */
  label: string;
  /** Кнопка выбора валюты. */
  selector: ReactNode;
  /** Поле суммы или результат. */
  children: ReactNode;
  theme: ConverterTheme;
}

const COMPACT_WIDTH = 360;

/** Карточка конвертера. На узких экранах (< 360 dp) выбор валюты и сумма идут друг под другом. */
export function ConverterCard({ label, selector, children, theme }: Props) {
  const { width } = useWindowDimensions();
  const compact = width < COMPACT_WIDTH;

  return (
    <View style={[styles.card, { backgroundColor: theme.surface, borderColor: theme.border }]}>
      <Text style={[styles.label, { color: theme.textSecondary }]}>{label}</Text>
      <View style={compact ? styles.column : styles.row}>
        <View style={compact ? styles.selectorCompact : styles.selector}>{selector}</View>
        <View style={compact ? styles.valueCompact : styles.value}>{children}</View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 18,
  },
  label: { fontSize: 13, fontWeight: '600', marginBottom: 10 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  column: { gap: 10 },
  selector: { flexShrink: 0 },
  selectorCompact: { alignSelf: 'stretch' },
  value: { flex: 1, minHeight: 44, justifyContent: 'center', alignItems: 'flex-end' },
  valueCompact: { minHeight: 44, justifyContent: 'center', alignItems: 'flex-end' },
});
