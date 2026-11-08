import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { toInputString, validateFormFields } from '../calculations';
import { describePriceError, fetchTopCoins, searchCoins } from '../priceService';
import { portfolioTheme as t } from '../theme';
import type { CoinOption, HoldingInput, HoldingUpdate, PortfolioHolding } from '../types';
import { CoinLogo } from './CoinLogo';

export type CoinSearchProvider = (query: string) => Promise<CoinOption[]>;

const defaultSearch: CoinSearchProvider = (query) =>
  query.trim() === '' ? fetchTopCoins() : searchCoins(query);

interface Props {
  visible: boolean;
  /** Запись для редактирования; null — режим добавления. */
  editing: PortfolioHolding | null;
  currency: string;
  existingCoinIds: string[];
  onClose: () => void;
  onAdd: (input: HoldingInput) => Promise<void>;
  onUpdate: (id: string, update: HoldingUpdate) => Promise<void>;
  /** Поставщик списка монет. По умолчанию — CoinGecko (топ по капитализации и поиск). */
  searchProvider?: CoinSearchProvider;
}

export function AssetFormModal({
  visible,
  editing,
  currency,
  existingCoinIds,
  onClose,
  onAdd,
  onUpdate,
  searchProvider = defaultSearch,
}: Props) {
  const [selected, setSelected] = useState<CoinOption | null>(null);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<CoinOption[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [quantity, setQuantity] = useState('');
  const [price, setPrice] = useState('');
  const [errors, setErrors] = useState<{ coin?: string; quantity?: string; avgBuyPrice?: string; form?: string }>({});
  const [saving, setSaving] = useState(false);

  // Сброс формы при открытии.
  useEffect(() => {
    if (!visible) return;
    setErrors({});
    setQuery('');
    setSearchError(null);
    setSaving(false);
    if (editing) {
      setSelected({
        id: editing.coinId,
        name: editing.name,
        symbol: editing.symbol.toUpperCase(),
        image: editing.image,
        marketCapRank: null,
      });
      setQuantity(toInputString(editing.quantity));
      setPrice(toInputString(editing.avgBuyPrice));
    } else {
      setSelected(null);
      setQuantity('');
      setPrice('');
    }
  }, [visible, editing]);

  // Поиск монет с задержкой ввода.
  useEffect(() => {
    if (!visible || editing || selected) return;
    let cancelled = false;
    setSearching(true);
    setSearchError(null);
    const timer = setTimeout(() => {
      searchProvider(query)
        .then((list) => {
          if (!cancelled) setResults(list);
        })
        .catch((e: unknown) => {
          if (!cancelled) {
            setResults([]);
            setSearchError(describePriceError(e));
          }
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, query.trim() === '' ? 0 : 400);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [visible, editing, selected, query, searchProvider]);

  const submit = async () => {
    if (saving) return;
    const next: typeof errors = {};

    if (!selected) next.coin = 'Выберите монету';
    else if (!editing && existingCoinIds.includes(selected.id)) {
      next.coin = 'Эта монета уже в портфеле. Отредактируйте существующую запись.';
    }

    const validation = validateFormFields({ quantity, avgBuyPrice: price });
    if (!validation.ok) {
      next.quantity = validation.errors.quantity;
      next.avgBuyPrice = validation.errors.avgBuyPrice;
    }

    if (next.coin || next.quantity || next.avgBuyPrice || !validation.ok || !selected) {
      setErrors(next);
      return;
    }

    setSaving(true);
    try {
      if (editing) {
        await onUpdate(editing.id, { quantity: validation.quantity, avgBuyPrice: validation.avgBuyPrice });
      } else {
        await onAdd({
          coinId: selected.id,
          name: selected.name,
          symbol: selected.symbol,
          image: selected.image,
          quantity: validation.quantity,
          avgBuyPrice: validation.avgBuyPrice,
        });
      }
      onClose();
    } catch (e) {
      setErrors({ form: e instanceof Error ? e.message : 'Не удалось сохранить запись.' });
      setSaving(false);
    }
  };

  const unit = currency.toUpperCase();

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <KeyboardAvoidingView
        style={styles.overlay}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <Pressable style={styles.backdrop} onPress={onClose} accessibilityLabel="Закрыть форму" />
        <View style={styles.sheet}>
          <Text style={styles.title}>{editing ? 'Изменить актив' : 'Добавить актив'}</Text>

          <ScrollView keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
            <Text style={styles.label}>Монета</Text>
            {selected ? (
              <View style={styles.selected}>
                <CoinLogo uri={selected.image} symbol={selected.symbol} size={32} />
                <View style={styles.selectedText}>
                  <Text style={styles.coinName} numberOfLines={1}>{selected.name}</Text>
                  <Text style={styles.coinSub} numberOfLines={1}>
                    {selected.symbol} · {selected.id}
                  </Text>
                </View>
                {!editing ? (
                  <Pressable onPress={() => setSelected(null)} hitSlop={8} accessibilityRole="button">
                    <Text style={styles.link}>Сменить</Text>
                  </Pressable>
                ) : null}
              </View>
            ) : (
              <View>
                <TextInput
                  style={styles.input}
                  value={query}
                  onChangeText={setQuery}
                  placeholder="Поиск по названию или тикеру"
                  placeholderTextColor={t.colors.textMuted}
                  autoCapitalize="none"
                  autoCorrect={false}
                />
                {searching ? (
                  <ActivityIndicator style={styles.spinner} color={t.colors.accent} />
                ) : searchError ? (
                  <Text style={styles.error}>{searchError}</Text>
                ) : results.length === 0 ? (
                  <Text style={styles.hint}>
                    {query.trim() === '' ? 'Нет данных для списка.' : 'Ничего не найдено.'}
                  </Text>
                ) : (
                  <View style={styles.results}>
                    {results.slice(0, 10).map((coin) => (
                      <Pressable
                        key={coin.id}
                        style={({ pressed }) => [styles.resultRow, pressed && styles.resultPressed]}
                        onPress={() => {
                          setSelected(coin);
                          setErrors((prev) => ({ ...prev, coin: undefined }));
                        }}
                        accessibilityRole="button"
                      >
                        <CoinLogo uri={coin.image} symbol={coin.symbol} size={28} />
                        <Text style={styles.resultName} numberOfLines={1}>{coin.name}</Text>
                        <Text style={styles.resultSymbol}>{coin.symbol}</Text>
                      </Pressable>
                    ))}
                  </View>
                )}
              </View>
            )}
            {errors.coin ? <Text style={styles.error}>{errors.coin}</Text> : null}

            <Text style={styles.label}>Количество монет</Text>
            <TextInput
              style={[styles.input, errors.quantity ? styles.inputError : null]}
              value={quantity}
              onChangeText={setQuantity}
              placeholder="0.5"
              placeholderTextColor={t.colors.textMuted}
              keyboardType="decimal-pad"
            />
            {errors.quantity ? <Text style={styles.error}>{errors.quantity}</Text> : null}

            <Text style={styles.label}>Средняя цена покупки, {unit} за монету</Text>
            <TextInput
              style={[styles.input, errors.avgBuyPrice ? styles.inputError : null]}
              value={price}
              onChangeText={setPrice}
              placeholder="42000"
              placeholderTextColor={t.colors.textMuted}
              keyboardType="decimal-pad"
            />
            {errors.avgBuyPrice ? <Text style={styles.error}>{errors.avgBuyPrice}</Text> : null}

            {errors.form ? <Text style={styles.error}>{errors.form}</Text> : null}
          </ScrollView>

          <View style={styles.buttons}>
            <Pressable style={[styles.button, styles.secondary]} onPress={onClose} accessibilityRole="button">
              <Text style={styles.secondaryText}>Отмена</Text>
            </Pressable>
            <Pressable
              style={[styles.button, styles.primary, saving && styles.disabled]}
              onPress={submit}
              disabled={saving}
              accessibilityRole="button"
            >
              <Text style={styles.primaryText}>{editing ? 'Сохранить' : 'Добавить'}</Text>
            </Pressable>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: { flex: 1, justifyContent: 'flex-end', backgroundColor: t.colors.overlay },
  backdrop: { ...StyleSheet.absoluteFillObject },
  sheet: {
    backgroundColor: t.colors.background,
    borderTopLeftRadius: t.radius.lg,
    borderTopRightRadius: t.radius.lg,
    borderWidth: 1,
    borderColor: t.colors.border,
    padding: t.spacing.lg,
    maxHeight: '90%',
  },
  title: { color: t.colors.text, fontSize: 20, fontWeight: '700', marginBottom: t.spacing.sm },
  label: { color: t.colors.textMuted, fontSize: 13, marginTop: t.spacing.lg, marginBottom: t.spacing.sm },
  input: {
    backgroundColor: t.colors.surface,
    borderWidth: 1,
    borderColor: t.colors.border,
    borderRadius: t.radius.md,
    color: t.colors.text,
    fontSize: 16,
    paddingHorizontal: t.spacing.lg,
    paddingVertical: 12,
  },
  inputError: { borderColor: t.colors.loss },
  error: { color: t.colors.loss, fontSize: 13, marginTop: t.spacing.sm },
  hint: { color: t.colors.textMuted, fontSize: 13, marginTop: t.spacing.md },
  spinner: { marginTop: t.spacing.lg },
  selected: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: t.colors.surface,
    borderWidth: 1,
    borderColor: t.colors.border,
    borderRadius: t.radius.md,
    padding: t.spacing.md,
  },
  selectedText: { flex: 1, marginHorizontal: t.spacing.md },
  coinName: { color: t.colors.text, fontSize: 15, fontWeight: '600' },
  coinSub: { color: t.colors.textMuted, fontSize: 12, marginTop: 2 },
  link: { color: t.colors.accent, fontSize: 14, fontWeight: '500' },
  results: {
    marginTop: t.spacing.sm,
    backgroundColor: t.colors.surface,
    borderRadius: t.radius.md,
    borderWidth: 1,
    borderColor: t.colors.border,
    overflow: 'hidden',
  },
  resultRow: { flexDirection: 'row', alignItems: 'center', padding: t.spacing.md },
  resultPressed: { backgroundColor: t.colors.surfaceRaised },
  resultName: { flex: 1, color: t.colors.text, fontSize: 15, marginLeft: t.spacing.md },
  resultSymbol: { color: t.colors.textMuted, fontSize: 13 },
  buttons: { flexDirection: 'row', marginTop: t.spacing.xl },
  button: { flex: 1, borderRadius: t.radius.md, paddingVertical: 14, alignItems: 'center' },
  primary: { backgroundColor: t.colors.accent, marginLeft: t.spacing.sm },
  primaryText: { color: t.colors.onAccent, fontSize: 16, fontWeight: '700' },
  secondary: { backgroundColor: t.colors.surface, borderWidth: 1, borderColor: t.colors.border, marginRight: t.spacing.sm },
  secondaryText: { color: t.colors.text, fontSize: 16, fontWeight: '500' },
  disabled: { opacity: 0.6 },
});
