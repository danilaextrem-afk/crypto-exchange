import React, { useCallback, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { CatalogStatus } from '../hooks/useCurrencyCatalog';
import type { ConverterTheme } from '../theme/converterTheme';
import type { CryptoCurrency, Currency } from '../types/converter';
import { CurrencyAvatar } from './CurrencyAvatar';
import { CurrencyPickerModal } from './CurrencyPickerModal';

interface Props {
  value: Currency;
  onChange: (currency: Currency) => void;
  coins: readonly CryptoCurrency[];
  catalogStatus: CatalogStatus;
  onReloadCatalog: () => void;
  /** Заголовок списка: «Отдаёте» / «Получаете». */
  title: string;
  theme: ConverterTheme;
}

/** Кнопка выбора валюты (логотип, тикер, название) + модальный список с поиском. */
export function CurrencySelector({ value, onChange, coins, catalogStatus, onReloadCatalog, title, theme }: Props) {
  const [open, setOpen] = useState(false);
  const handleClose = useCallback(() => setOpen(false), []);

  return (
    <>
      <Pressable
        onPress={() => setOpen(true)}
        accessibilityRole="button"
        accessibilityLabel={`${title}: ${value.name}, ${value.symbol}. Нажмите, чтобы выбрать другую валюту`}
        style={({ pressed }) => [
          styles.pill,
          { backgroundColor: theme.surfaceAlt, borderColor: theme.border, opacity: pressed ? 0.8 : 1 },
        ]}
      >
        <CurrencyAvatar currency={value} size={32} theme={theme} />
        <View style={styles.texts}>
          <Text style={[styles.symbol, { color: theme.text }]} numberOfLines={1}>
            {value.symbol}
          </Text>
          <Text style={[styles.name, { color: theme.textMuted }]} numberOfLines={1}>
            {value.name}
          </Text>
        </View>
        <Text style={[styles.chevron, { color: theme.textSecondary }]}>▾</Text>
      </Pressable>

      <CurrencyPickerModal
        visible={open}
        title={title}
        selected={value}
        coins={coins}
        catalogStatus={catalogStatus}
        onReloadCatalog={onReloadCatalog}
        onSelect={onChange}
        onClose={handleClose}
        theme={theme}
      />
    </>
  );
}

const styles = StyleSheet.create({
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    maxWidth: 190,
    paddingVertical: 8,
    paddingLeft: 8,
    paddingRight: 12,
    borderRadius: 24,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  texts: { flexShrink: 1 },
  symbol: { fontSize: 16, fontWeight: '700' },
  name: { fontSize: 11, marginTop: 1 },
  chevron: { fontSize: 14 },
});
