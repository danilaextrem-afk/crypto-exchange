import React from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import type { ConverterTheme } from '../theme/converterTheme';
import type { ConversionRate, Currency } from '../types/converter';
import { div, DECIMAL_ONE } from '../utils/decimal';
import { formatDuration, formatRate, formatTime } from '../utils/format';

interface Props {
  from: Currency;
  to: Currency;
  /** Только свежий курс. null — курс не показывается. */
  rate: ConversionRate | null;
  isLoading: boolean;
  onRefresh: () => void;
  theme: ConverterTheme;
}

/** Если источник не обновлял цену дольше этого времени, показываем предупреждение. */
const SOURCE_LAG_WARNING_MS = 10 * 60_000;

const ROUTE_NOTE: Record<ConversionRate['route'], string | null> = {
  same: null,
  direct: null,
  'usd-cross': 'Кросс-курс по ценам в USD',
  'btc-bridge': 'Кросс-курс через котировки BTC',
};

/** Текущий курс (прямой и обратный), время обновления, кнопка «Обновить». */
export function RateSummary({ from, to, rate, isLoading, onRefresh, theme }: Props) {
  const inverse = rate ? div(DECIMAL_ONE, rate.rate) : null;
  const sourceLag = rate && rate.updatedAt !== null ? rate.fetchedAt - rate.updatedAt : null;
  const routeNote = rate ? ROUTE_NOTE[rate.route] : null;

  return (
    <View style={[styles.box, { backgroundColor: theme.surface, borderColor: theme.border }]}>
      <View style={styles.headerRow}>
        <Text style={[styles.heading, { color: theme.textSecondary }]}>Курс</Text>
        <Pressable
          onPress={onRefresh}
          disabled={isLoading}
          hitSlop={10}
          accessibilityRole="button"
          accessibilityLabel="Обновить курс"
          style={styles.refresh}
        >
          {isLoading ? (
            <ActivityIndicator size="small" color={theme.accent} />
          ) : (
            <Text style={[styles.refreshText, { color: theme.accent }]}>Обновить</Text>
          )}
        </Pressable>
      </View>

      {rate ? (
        <>
          <Text style={[styles.rate, { color: theme.text }]} selectable>
            {`1 ${from.symbol} = ${formatRate(rate.rate)} ${to.symbol}`}
          </Text>
          {inverse ? (
            <Text style={[styles.inverse, { color: theme.textSecondary }]} selectable>
              {`1 ${to.symbol} = ${formatRate(inverse)} ${from.symbol}`}
            </Text>
          ) : null}
          {rate.route !== 'same' ? (
            <Text style={[styles.meta, { color: theme.textMuted }]}>
              {rate.updatedAt !== null
                ? `Обновлено в ${formatTime(rate.updatedAt)} · CoinGecko`
                : `Получено в ${formatTime(rate.fetchedAt)} · CoinGecko`}
              {routeNote ? `\n${routeNote}` : ''}
            </Text>
          ) : null}
          {sourceLag !== null && sourceLag > SOURCE_LAG_WARNING_MS ? (
            <Text style={[styles.lagWarning, { color: theme.warning }]}>
              {`Источник обновлял цену ${formatDuration(sourceLag)} назад — курс может отличаться от рыночного.`}
            </Text>
          ) : null}
        </>
      ) : (
        <Text style={[styles.placeholder, { color: theme.textMuted }]}>
          {isLoading ? 'Загружаем курс…' : 'Курс не загружен'}
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  box: {
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
    paddingVertical: 14,
    gap: 4,
  },
  headerRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 24 },
  heading: { fontSize: 13, fontWeight: '600' },
  refresh: { minWidth: 70, alignItems: 'flex-end' },
  refreshText: { fontSize: 14, fontWeight: '600' },
  rate: { fontSize: 17, fontWeight: '700' },
  inverse: { fontSize: 14 },
  meta: { fontSize: 12, marginTop: 6, lineHeight: 17 },
  lagWarning: { fontSize: 12, marginTop: 4, lineHeight: 17 },
  placeholder: { fontSize: 14 },
});
