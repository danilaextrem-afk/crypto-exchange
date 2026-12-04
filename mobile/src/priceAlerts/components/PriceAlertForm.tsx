import { useEffect, useState } from 'react';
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
import { describeCoinGeckoError, fetchTopCoins, searchCoins } from '../services/coinGeckoService';
import { validateAlertForm } from '../services/priceAlertService';
import { alertsTheme as t } from '../theme';
import type {
  AlertCondition,
  CoinOption,
  PriceAlert,
  PriceAlertInput,
  PriceAlertUpdate,
} from '../types/priceAlert';
import { toInputString } from '../utils/format';
import { CoinLogo } from './CoinLogo';

export type CoinSearchProvider = (query: string) => Promise<CoinOption[]>;

const defaultSearch: CoinSearchProvider = (query) =>
  query.trim() === '' ? fetchTopCoins() : searchCoins(query);

interface Props {
  visible: boolean;
  /** Оповещение для редактирования; null — создание. */
  editing: PriceAlert | null;
  currency: string;
  existing: PriceAlert[];
  onClose: () => void;
  onAdd: (input: Omit<PriceAlertInput, 'currency'>) => Promise<void>;
  onUpdate: (id: string, update: PriceAlertUpdate) => Promise<void>;
  searchProvider?: CoinSearchProvider;
  /** Монета, выбранная заранее (переход со страницы монеты); только для нового оповещения. */
  initialCoin?: CoinOption | null;
}

export function PriceAlertForm({
  visible,
  editing,
  currency,
  existing,
  onClose,
  onAdd,
  onUpdate,
  searchProvider = defaultSearch,
  initialCoin = null,
}: Props) {
  const [selected, setSelected] = useState<CoinOption | null>(null);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<CoinOption[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [condition, setCondition] = useState<AlertCondition>('above');
  const [target, setTarget] = useState('');
  // Phase 11: «Цена» — a fixed target; «Изменение, %» — the server counts the target from the current price.
  const [mode, setMode] = useState<'price' | 'percent'>('price');
  const [percent, setPercent] = useState('');
  const [errors, setErrors] = useState<{ coin?: string; targetPrice?: string; form?: string }>({});
  const [saving, setSaving] = useState(false);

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
      setCondition(editing.condition);
      setTarget(toInputString(editing.targetPrice));
    } else {
      setSelected(initialCoin);
      setCondition('above');
      setTarget('');
      setMode('price');
      setPercent('');
    }
  }, [visible, editing, initialCoin]);

  useEffect(() => {
    if (!visible || editing || selected) return;
    let cancelled = false;
    setSearching(true);
    setSearchError(null);
    const timer = setTimeout(
      () => {
        searchProvider(query)
          .then((list) => {
            if (!cancelled) setResults(list);
          })
          .catch((e: unknown) => {
            if (!cancelled) {
              setResults([]);
              setSearchError(describeCoinGeckoError(e));
            }
          })
          .finally(() => {
            if (!cancelled) setSearching(false);
          });
      },
      query.trim() === '' ? 0 : 400,
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [visible, editing, selected, query, searchProvider]);

  const submit = async () => {
    if (saving) return;
    if (!editing && mode === 'percent') {
      const value = Number(percent.replace(',', '.'));
      if (!selected) {
        setErrors({ coin: 'Выберите монету' });
        return;
      }
      if (!Number.isFinite(value) || value <= 0 || (condition === 'below' ? value >= 100 : value > 1000)) {
        setErrors({ targetPrice: condition === 'below' ? 'Процент — больше 0 и меньше 100' : 'Процент — больше 0 и не больше 1000' });
        return;
      }
      setSaving(true);
      try {
        await onAdd({ coinId: selected.id, name: selected.name, symbol: selected.symbol, image: selected.image, condition, targetPrice: 0, changePercent: value });
        onClose();
      } catch (e) {
        setErrors({ form: e instanceof Error ? e.message : 'Не удалось сохранить оповещение.' });
        setSaving(false);
      }
      return;
    }
    const validation = validateAlertForm({
      coinId: selected?.id ?? null,
      condition,
      targetPrice: target,
      currency: editing?.currency ?? currency,
      existing,
      editingId: editing?.id ?? null,
    });
    if (!validation.ok || !selected) {
      setErrors(validation.ok ? { coin: 'Выберите монету' } : validation.errors);
      return;
    }

    setSaving(true);
    try {
      if (editing) {
        await onUpdate(editing.id, { condition, targetPrice: validation.targetPrice });
      } else {
        await onAdd({
          coinId: selected.id,
          name: selected.name,
          symbol: selected.symbol,
          image: selected.image,
          condition,
          targetPrice: validation.targetPrice,
        });
      }
      onClose();
    } catch (e) {
      setErrors({ form: e instanceof Error ? e.message : 'Не удалось сохранить оповещение.' });
      setSaving(false);
    }
  };

  const unit = (editing?.currency ?? currency).toUpperCase();

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <KeyboardAvoidingView style={styles.overlay} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <Pressable style={styles.backdrop} onPress={onClose} accessibilityLabel="Закрыть форму" />
        <View style={styles.sheet}>
          <Text style={styles.title}>{editing ? 'Изменить оповещение' : 'Новое оповещение'}</Text>

          <ScrollView keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
            <Text style={styles.label}>Монета</Text>
            {selected ? (
              <View style={styles.selected}>
                <CoinLogo uri={selected.image} symbol={selected.symbol} size={32} />
                <View style={styles.selectedText}>
                  <Text style={styles.coinName} numberOfLines={1}>{selected.name}</Text>
                  <Text style={styles.coinSub} numberOfLines={1}>{selected.symbol} · {selected.id}</Text>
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
                  <Text style={styles.hint}>{query.trim() === '' ? 'Нет данных для списка.' : 'Ничего не найдено.'}</Text>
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

            <Text style={styles.label}>Условие</Text>
            <View style={styles.segment}>
              {(['above', 'below'] as const).map((value) => {
                const active = condition === value;
                return (
                  <Pressable
                    key={value}
                    style={[styles.segmentItem, active && styles.segmentActive]}
                    onPress={() => setCondition(value)}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                  >
                    <Text style={[styles.segmentText, active && styles.segmentTextActive]}>
                      {value === 'above' ? 'Цена выше' : 'Цена ниже'}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            {!editing ? (
              <View style={styles.segment}>
                {(['price', 'percent'] as const).map((value) => {
                  const active = mode === value;
                  return (
                    <Pressable key={value} style={[styles.segmentItem, active && styles.segmentActive]} onPress={() => setMode(value)} accessibilityRole="button" accessibilityState={{ selected: active }}>
                      <Text style={[styles.segmentText, active && styles.segmentTextActive]}>{value === 'price' ? 'Цена' : 'Изменение, %'}</Text>
                    </Pressable>
                  );
                })}
              </View>
            ) : null}
            {mode === 'percent' && !editing ? (
              <>
                <Text style={styles.label}>{condition === 'above' ? 'Рост на, %' : 'Падение на, %'}</Text>
                <TextInput style={[styles.input, errors.targetPrice ? styles.inputError : null]} value={percent} onChangeText={setPercent} placeholder="5" placeholderTextColor={t.colors.textMuted} keyboardType="decimal-pad" accessibilityLabel={condition === 'above' ? 'Рост на, процентов' : 'Падение на, процентов'} />
                {errors.targetPrice ? <Text style={styles.error}>{errors.targetPrice}</Text> : null}
                <Text style={styles.hint}>Сервер возьмёт текущую цену CoinGecko и поставит порог на {percent === '' ? 'N' : percent} % {condition === 'above' ? 'выше' : 'ниже'} неё.</Text>
              </>
            ) : (
              <>
                <Text style={styles.label}>Целевая цена, {unit}</Text>
                <TextInput
                  style={[styles.input, errors.targetPrice ? styles.inputError : null]}
                  value={target}
                  onChangeText={setTarget}
                  placeholder="70000"
                  placeholderTextColor={t.colors.textMuted}
                  keyboardType="decimal-pad"
                />
                {errors.targetPrice ? <Text style={styles.error}>{errors.targetPrice}</Text> : null}
                <Text style={styles.hint}>
                  Уведомление придёт, когда цена станет {condition === 'above' ? 'равна порогу или выше' : 'равна порогу или ниже'}.
                </Text>
              </>
            )}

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
              <Text style={styles.primaryText}>{editing ? 'Сохранить' : 'Создать'}</Text>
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
  hint: { color: t.colors.textMuted, fontSize: 12, marginTop: t.spacing.sm },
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
  segment: {
    flexDirection: 'row',
    backgroundColor: t.colors.surface,
    borderRadius: t.radius.md,
    borderWidth: 1,
    borderColor: t.colors.border,
    padding: 3,
  },
  segmentItem: { flex: 1, paddingVertical: 10, alignItems: 'center', borderRadius: t.radius.sm },
  segmentActive: { backgroundColor: t.colors.surfaceRaised, borderWidth: 1, borderColor: t.colors.border },
  segmentText: { color: t.colors.textMuted, fontSize: 15, fontWeight: '500' },
  segmentTextActive: { color: t.colors.text, fontWeight: '700' },
  buttons: { flexDirection: 'row', marginTop: t.spacing.xl },
  button: { flex: 1, borderRadius: t.radius.md, paddingVertical: 14, alignItems: 'center' },
  primary: { backgroundColor: t.colors.accent, marginLeft: t.spacing.sm },
  primaryText: { color: t.colors.onAccent, fontSize: 16, fontWeight: '700' },
  secondary: { backgroundColor: t.colors.surface, borderWidth: 1, borderColor: t.colors.border, marginRight: t.spacing.sm },
  secondaryText: { color: t.colors.text, fontSize: 16, fontWeight: '500' },
  disabled: { opacity: 0.6 },
});
