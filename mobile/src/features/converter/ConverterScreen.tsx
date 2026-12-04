import { useMemo } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useColorScheme,
  View,
} from 'react-native';

import { ConverterCard } from './components/ConverterCard';
import { CurrencySelector } from './components/CurrencySelector';
import { RateSummary } from './components/RateSummary';
import { StatusBanner } from './components/StatusBanner';
import { useConverter } from './hooks/useConverter';
import { useCurrencyCatalog } from './hooks/useCurrencyCatalog';
import { resolveTheme } from './theme/converterTheme';
import type { ConverterTheme } from './theme/converterTheme';
import type { Currency } from './types/converter';
import { MAX_FRACTION_DIGITS, MAX_INTEGER_DIGITS } from './utils/amountInput';
import { enrichCurrency } from './utils/currency';
import { describeError } from './utils/errorMessages';
import { formatAmount, formatTime } from './utils/format';
import { readable } from '../../ui/layout';

export interface ConverterScreenProps {
  /** Переопределение цветов (например, токены темы VeltriX). */
  theme?: Partial<ConverterTheme>;
  /** Принудительная схема. По умолчанию — системная (если не определена, тёмная). */
  colorScheme?: 'light' | 'dark';
  /** Статус сети от хост-приложения (NetInfo). false → запросы не отправляются. */
  isConnected?: boolean;
  initialFrom?: Currency;
  initialTo?: Currency;
  initialAmount?: string;
  /** Период автообновления курса, мс (0 — выключено, по умолчанию 60 000). */
  autoRefreshMs?: number;
  /** Через сколько мс курс считается устаревшим (по умолчанию 180 000). */
  staleAfterMs?: number;
  /** Показывать заголовок «Конвертер» внутри экрана. Выключите, если заголовок рисует навигация. */
  showTitle?: boolean;
  /** Сдвиг клавиатуры на iOS, если над экраном есть шапка навигации (обычно её высота). */
  keyboardVerticalOffset?: number;
}

function amountFontSize(length: number): number {
  if (length <= 10) return 28;
  if (length <= 14) return 24;
  if (length <= 18) return 20;
  return 16;
}

export function ConverterScreen({
  theme: themeOverride,
  colorScheme,
  isConnected,
  initialFrom,
  initialTo,
  initialAmount,
  autoRefreshMs,
  staleAfterMs,
  showTitle = true,
  keyboardVerticalOffset = 0,
}: ConverterScreenProps) {
  const systemScheme = useColorScheme();
  const scheme = colorScheme ?? (systemScheme === 'light' ? 'light' : 'dark');
  const theme = useMemo(() => resolveTheme(scheme, themeOverride), [scheme, themeOverride]);

  const catalog = useCurrencyCatalog();
  const converter = useConverter({ initialFrom, initialTo, initialAmount, isConnected, autoRefreshMs, staleAfterMs });
  const { from, to, rate, result, error, isLoading, isStale, amount, amountText, amountInputError } = converter;

  // Подставляем логотипы из загруженного каталога (по CoinGecko ID).
  const fromView = useMemo(() => enrichCurrency(from, catalog.coins), [from, catalog.coins]);
  const toView = useMemo(() => enrichCurrency(to, catalog.coins), [to, catalog.coins]);

  const resultText = result ? formatAmount(result, to.kind) : null;

  const banner = useMemo(() => {
    if (error && !rate) {
      return { tone: 'error' as const, ...describeError(error), actionLabel: 'Повторить' };
    }
    if (isStale) {
      return {
        tone: 'warning' as const,
        title: 'Курс устарел',
        message: 'Результат скрыт, пока курс не обновлён. Нажмите «Обновить».',
        actionLabel: 'Обновить',
      };
    }
    if (error && rate) {
      return {
        tone: 'warning' as const,
        title: 'Не удалось обновить курс',
        message: `${describeError(error).title}. Результат рассчитан по курсу, полученному в ${formatTime(rate.fetchedAt)}.`,
        actionLabel: 'Повторить',
      };
    }
    return null;
  }, [error, rate, isStale]);

  const renderResult = () => {
    if (resultText !== null) {
      return (
        <Text
          style={[styles.result, { color: theme.text, fontSize: amountFontSize(resultText.length) }]}
          numberOfLines={1}
          adjustsFontSizeToFit
          minimumFontScale={0.5}
          selectable
          accessibilityLabel={`Результат: ${resultText} ${to.symbol}`}
        >
          {resultText}
        </Text>
      );
    }
    if (isLoading && !rate) {
      return <ActivityIndicator color={theme.accent} accessibilityLabel="Загрузка курса" />;
    }
    if (rate && amount === null) {
      return (
        <Text accessibilityLabel="Введите сумму для расчёта" style={[styles.result, { color: theme.textMuted, fontSize: 28 }]}>
          —
        </Text>
      );
    }
    return (
      <Text style={[styles.result, { color: theme.textMuted, fontSize: 28 }]} accessibilityLabel="Результат недоступен">
        —
      </Text>
    );
  };

  return (
    <KeyboardAvoidingView
      style={[styles.flex, { backgroundColor: theme.background }]}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      keyboardVerticalOffset={keyboardVerticalOffset}
    >
      <ScrollView
        contentContainerStyle={[styles.content, readable]}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        showsVerticalScrollIndicator={false}
      >
        {showTitle ? <Text style={[styles.title, { color: theme.text }]}>Конвертер</Text> : null}

        <ConverterCard
          label="Отдаёте"
          theme={theme}
          selector={
            <CurrencySelector
              value={fromView}
              onChange={converter.setFrom}
              coins={catalog.coins}
              catalogStatus={catalog.status}
              onReloadCatalog={catalog.reload}
              title="Отдаёте"
              theme={theme}
            />
          }
        >
          <TextInput
            value={amountText}
            onChangeText={converter.setAmountText}
            placeholder="0"
            placeholderTextColor={theme.textMuted}
            keyboardType="decimal-pad"
            autoCorrect={false}
            selectTextOnFocus
            accessibilityLabel={`Сумма в ${from.symbol}`}
            style={[styles.input, { color: theme.text, fontSize: amountFontSize(amountText.length) }]}
          />
          {amountInputError !== null ? (
            <Text
              accessibilityRole="alert"
              accessibilityLiveRegion="polite"
              style={[styles.amountError, { color: theme.danger }]}
            >
              {amountInputError === 'range'
                ? `Сумма не изменена. До ${MAX_INTEGER_DIGITS} цифр до разделителя и до ${MAX_FRACTION_DIGITS} после него.`
                : 'Сумма не изменена. Проверьте формат числа и разделители.'}
            </Text>
          ) : null}
        </ConverterCard>

        <View style={styles.swapWrap}>
          <Pressable
            onPress={converter.swap}
            accessibilityRole="button"
            accessibilityLabel="Поменять валюты местами"
            style={({ pressed }) => [
              styles.swap,
              {
                backgroundColor: theme.accent,
                borderColor: theme.background,
                opacity: pressed ? 0.85 : 1,
              },
            ]}
          >
            <Text style={[styles.swapIcon, { color: theme.accentText }]}>↑↓</Text>
          </Pressable>
        </View>

        <ConverterCard
          label="Получаете"
          theme={theme}
          selector={
            <CurrencySelector
              value={toView}
              onChange={converter.setTo}
              coins={catalog.coins}
              catalogStatus={catalog.status}
              onReloadCatalog={catalog.reload}
              title="Получаете"
              theme={theme}
            />
          }
        >
          {renderResult()}
        </ConverterCard>

        <RateSummary from={from} to={to} rate={rate} isLoading={isLoading} onRefresh={converter.refresh} theme={theme} />

        {banner ? (
          <StatusBanner
            tone={banner.tone}
            title={banner.title}
            message={banner.message}
            actionLabel={banner.actionLabel}
            onAction={converter.refresh}
            theme={theme}
          />
        ) : null}

        <Text style={[styles.attribution, { color: theme.textMuted }]}>
          Данные о курсах: CoinGecko. Расчёт ориентировочный и не является предложением обмена.
        </Text>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { padding: 16, paddingBottom: 40, gap: 12 },
  title: { fontSize: 26, fontWeight: '800', marginBottom: 4 },
  input: {
    alignSelf: 'stretch',
    textAlign: 'right',
    fontWeight: '700',
    paddingVertical: 4,
    paddingHorizontal: 0,
    minWidth: 80,
  },
  amountError: { alignSelf: 'stretch', textAlign: 'right', fontSize: 12, lineHeight: 16 },
  result: { fontWeight: '700', textAlign: 'right', alignSelf: 'stretch' },
  swapWrap: { alignItems: 'center', marginVertical: -26, zIndex: 2, elevation: 3 },
  swap: {
    width: 46,
    height: 46,
    borderRadius: 23,
    borderWidth: 4,
    alignItems: 'center',
    justifyContent: 'center',
  },
  swapIcon: { fontSize: 15, fontWeight: '800' },
  attribution: { fontSize: 11, lineHeight: 16, textAlign: 'center', marginTop: 4 },
});

export default ConverterScreen;
