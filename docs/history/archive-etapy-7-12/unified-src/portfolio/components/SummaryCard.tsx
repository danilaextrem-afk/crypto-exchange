import React from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import { formatMoney, formatPercent, formatSignedMoney } from '../calculations';
import { portfolioTheme as t } from '../theme';
import type { PortfolioSummary, PriceStatus } from '../types';

interface Props {
  summary: PortfolioSummary;
  currency: string;
  priceStatus: PriceStatus;
  lastUpdated: number | null;
  hasHoldings: boolean;
}

export function SummaryCard({ summary, currency, priceStatus, lastUpdated, hasHoldings }: Props) {
  const { totalCurrentValue, totalInvested, pnl, pnlPercent, isPartial, missingCount } = summary;
  const pnlColor =
    pnl === null || pnl === 0 ? t.colors.textMuted : pnl > 0 ? t.colors.gain : t.colors.loss;

  const valueText =
    totalCurrentValue !== null
      ? formatMoney(totalCurrentValue, currency)
      : priceStatus === 'loading'
        ? 'Загрузка…'
        : 'Цены недоступны';

  return (
    <View style={styles.card} accessibilityRole="summary">
      <View style={styles.titleRow}>
        <Text style={styles.label}>Стоимость портфеля</Text>
        {priceStatus === 'loading' && hasHoldings ? (
          <ActivityIndicator size="small" color={t.colors.accent} />
        ) : null}
      </View>

      <Text
        style={[styles.value, totalCurrentValue === null && styles.valueMuted]}
        numberOfLines={1}
        adjustsFontSizeToFit
      >
        {valueText}
      </Text>

      <View style={styles.pnlRow}>
        <Text style={[styles.pnl, { color: pnlColor }]}>
          {pnl === null ? '—' : formatSignedMoney(pnl, currency)}
          {pnlPercent !== null ? `  (${formatPercent(pnlPercent)})` : ''}
        </Text>
        <Text style={styles.pnlCaption}>нереализованный результат</Text>
      </View>

      <View style={styles.divider} />

      <View style={styles.metaRow}>
        <View>
          <Text style={styles.metaLabel}>Вложено</Text>
          <Text style={styles.metaValue}>{formatMoney(totalInvested, currency)}</Text>
        </View>
        <View style={styles.metaRight}>
          <Text style={styles.metaLabel}>Обновлено</Text>
          <Text style={styles.metaValue}>
            {lastUpdated
              ? new Date(lastUpdated).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
              : '—'}
          </Text>
        </View>
      </View>

      {isPartial && hasHoldings && totalCurrentValue !== null ? (
        <Text style={styles.note}>
          Нет цены у активов: {missingCount}. Они не входят в стоимость и результат.
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: t.colors.surface,
    borderRadius: t.radius.lg,
    borderWidth: 1,
    borderColor: t.colors.border,
    padding: t.spacing.lg,
    marginBottom: t.spacing.lg,
  },
  titleRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', minHeight: 20 },
  label: { color: t.colors.textMuted, fontSize: 14 },
  value: { color: t.colors.text, fontSize: 36, fontWeight: '700', marginTop: t.spacing.xs },
  valueMuted: { color: t.colors.textMuted, fontSize: 24 },
  pnlRow: { marginTop: t.spacing.xs },
  pnl: { fontSize: 17, fontWeight: '600' },
  pnlCaption: { color: t.colors.textMuted, fontSize: 12, marginTop: 2 },
  divider: { height: 1, backgroundColor: t.colors.border, marginVertical: t.spacing.md },
  metaRow: { flexDirection: 'row', justifyContent: 'space-between' },
  metaRight: { alignItems: 'flex-end' },
  metaLabel: { color: t.colors.textMuted, fontSize: 12 },
  metaValue: { color: t.colors.text, fontSize: 15, fontWeight: '500', marginTop: 2 },
  note: { color: t.colors.warning, fontSize: 12, marginTop: t.spacing.md },
});
