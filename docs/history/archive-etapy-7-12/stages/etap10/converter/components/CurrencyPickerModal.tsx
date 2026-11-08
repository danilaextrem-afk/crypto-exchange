import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import { useCurrencySearch } from '../hooks/useCurrencySearch';
import type { CatalogStatus } from '../hooks/useCurrencyCatalog';
import type { ConverterTheme } from '../theme/converterTheme';
import type { CryptoCurrency, Currency } from '../types/converter';
import { currencyKey } from '../utils/currency';
import { CurrencyAvatar } from './CurrencyAvatar';

interface Props {
  visible: boolean;
  title: string;
  selected: Currency;
  coins: readonly CryptoCurrency[];
  catalogStatus: CatalogStatus;
  onReloadCatalog: () => void;
  onSelect: (currency: Currency) => void;
  onClose: () => void;
  theme: ConverterTheme;
}

type Row =
  | { type: 'header'; key: string; title: string }
  | { type: 'currency'; key: string; currency: Currency };

/** Модальный список валют с поиском по тикеру, названию и CoinGecko ID. */
export function CurrencyPickerModal({
  visible,
  title,
  selected,
  coins,
  catalogStatus,
  onReloadCatalog,
  onSelect,
  onClose,
  theme,
}: Props) {
  const [query, setQuery] = useState('');

  useEffect(() => {
    if (visible) setQuery('');
  }, [visible]);

  const search = useCurrencySearch(query, coins, visible);
  const selectedKey = currencyKey(selected);
  const hasQuery = query.trim() !== '';

  const rows = useMemo<Row[]>(() => {
    const list: Row[] = [];
    if (search.fiat.length > 0) {
      list.push({ type: 'header', key: 'header:fiat', title: 'Валюты' });
      for (const currency of search.fiat) {
        list.push({ type: 'currency', key: currencyKey(currency), currency });
      }
    }
    if (search.crypto.length > 0) {
      list.push({ type: 'header', key: 'header:crypto', title: 'Криптовалюты' });
      for (const currency of search.crypto) {
        list.push({ type: 'currency', key: currencyKey(currency), currency });
      }
    }
    return list;
  }, [search.fiat, search.crypto]);

  const handleSelect = useCallback(
    (currency: Currency) => {
      onSelect(currency);
      onClose();
    },
    [onSelect, onClose],
  );

  const renderItem = useCallback(
    ({ item }: { item: Row }) => {
      if (item.type === 'header') {
        return <Text style={[styles.sectionTitle, { color: theme.textMuted }]}>{item.title}</Text>;
      }
      const { currency } = item;
      const isSelected = currencyKey(currency) === selectedKey;
      return (
        <Pressable
          onPress={() => handleSelect(currency)}
          accessibilityRole="button"
          accessibilityState={{ selected: isSelected }}
          accessibilityLabel={`${currency.name}, ${currency.symbol}`}
          style={({ pressed }) => [
            styles.row,
            { backgroundColor: pressed || isSelected ? theme.surfaceAlt : 'transparent' },
          ]}
        >
          <CurrencyAvatar currency={currency} size={36} theme={theme} />
          <View style={styles.rowText}>
            <Text style={[styles.rowSymbol, { color: theme.text }]} numberOfLines={1}>
              {currency.symbol}
              <Text style={[styles.rowName, { color: theme.textSecondary }]}>{`  ${currency.name}`}</Text>
            </Text>
            {currency.kind === 'crypto' ? (
              <Text style={[styles.rowId, { color: theme.textMuted }]} numberOfLines={1}>
                {currency.id}
              </Text>
            ) : null}
          </View>
          {isSelected ? <Text style={[styles.check, { color: theme.accent }]}>✓</Text> : null}
        </Pressable>
      );
    },
    [handleSelect, selectedKey, theme],
  );

  const listHeader = (
    <View>
      {catalogStatus === 'loading' ? (
        <View style={styles.notice}>
          <ActivityIndicator size="small" color={theme.accent} />
          <Text style={[styles.noticeText, { color: theme.textSecondary }]}>Загружаем список монет…</Text>
        </View>
      ) : null}
      {catalogStatus === 'error' ? (
        <View style={[styles.noticeBox, { backgroundColor: theme.warningSurface }]}>
          <Text style={[styles.noticeText, { color: theme.warning }]}>
            Полный список монет не загружен. Доступны популярные монеты и онлайн-поиск.
          </Text>
          <Pressable onPress={onReloadCatalog} accessibilityRole="button">
            <Text style={[styles.noticeAction, { color: theme.accent }]}>Повторить</Text>
          </Pressable>
        </View>
      ) : null}
      {hasQuery && search.remoteStatus === 'loading' ? (
        <View style={styles.notice}>
          <ActivityIndicator size="small" color={theme.accent} />
          <Text style={[styles.noticeText, { color: theme.textSecondary }]}>Ищем в CoinGecko…</Text>
        </View>
      ) : null}
      {hasQuery && search.remoteStatus === 'error' ? (
        <Text style={[styles.noticeText, styles.noticePadded, { color: theme.warning }]}>
          Онлайн-поиск недоступен — показаны только загруженные монеты.
        </Text>
      ) : null}
    </View>
  );

  const listEmpty =
    search.remoteStatus === 'loading' ? null : (
      <View style={styles.empty}>
        <Text style={[styles.emptyTitle, { color: theme.text }]}>Ничего не найдено</Text>
        <Text style={[styles.emptyText, { color: theme.textSecondary }]}>
          Попробуйте тикер (BTC), название (Bitcoin) или CoinGecko ID (bitcoin-cash).
        </Text>
      </View>
    );

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle={Platform.OS === 'ios' ? 'pageSheet' : undefined}
      onRequestClose={onClose}
    >
      <KeyboardAvoidingView
        style={[styles.container, { backgroundColor: theme.background }]}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <View style={styles.header}>
          <Text style={[styles.title, { color: theme.text }]}>{title}</Text>
          <Pressable
            onPress={onClose}
            hitSlop={12}
            accessibilityRole="button"
            accessibilityLabel="Закрыть список валют"
          >
            <Text style={[styles.close, { color: theme.accent }]}>Закрыть</Text>
          </Pressable>
        </View>

        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder="Поиск: BTC, Bitcoin, bitcoin-cash…"
          placeholderTextColor={theme.textMuted}
          autoCapitalize="none"
          autoCorrect={false}
          clearButtonMode="while-editing"
          returnKeyType="search"
          accessibilityLabel="Поиск валюты"
          style={[
            styles.search,
            { color: theme.text, backgroundColor: theme.surface, borderColor: theme.border },
          ]}
        />

        <FlatList
          data={rows}
          keyExtractor={(row) => row.key}
          renderItem={renderItem}
          ListHeaderComponent={listHeader}
          ListEmptyComponent={listEmpty}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          initialNumToRender={20}
          contentContainerStyle={styles.listContent}
        />
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingTop: 16,
    paddingBottom: 12,
  },
  title: { fontSize: 20, fontWeight: '700' },
  close: { fontSize: 16, fontWeight: '600' },
  search: {
    marginHorizontal: 16,
    marginBottom: 8,
    height: 46,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    fontSize: 16,
  },
  listContent: { paddingBottom: 32 },
  sectionTitle: {
    fontSize: 12,
    fontWeight: '700',
    letterSpacing: 0.6,
    textTransform: 'uppercase',
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 6,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 10,
    gap: 12,
  },
  rowText: { flex: 1 },
  rowSymbol: { fontSize: 16, fontWeight: '700' },
  rowName: { fontSize: 14, fontWeight: '400' },
  rowId: { fontSize: 12, marginTop: 2 },
  check: { fontSize: 18, fontWeight: '700' },
  notice: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  noticeBox: {
    marginHorizontal: 16,
    marginVertical: 8,
    padding: 12,
    borderRadius: 12,
    gap: 6,
  },
  noticeText: { fontSize: 13, lineHeight: 18 },
  noticePadded: { paddingHorizontal: 16, paddingVertical: 6 },
  noticeAction: { fontSize: 14, fontWeight: '600' },
  empty: { alignItems: 'center', paddingHorizontal: 32, paddingTop: 48, gap: 6 },
  emptyTitle: { fontSize: 16, fontWeight: '600' },
  emptyText: { fontSize: 14, textAlign: 'center', lineHeight: 20 },
});
