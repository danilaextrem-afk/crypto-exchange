import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import {
  formatMoney,
  formatPercent,
  formatQuantity,
  formatSignedMoney,
} from '../calculations';
import { portfolioTheme as t } from '../theme';
import type { HoldingMetrics } from '../types';
import { CoinLogo } from './CoinLogo';

interface Props {
  item: HoldingMetrics;
  currency: string;
  onPress?: () => void;
  onEdit: () => void;
  onDelete: () => void;
}

export function AssetRow({ item, currency, onPress, onEdit, onDelete }: Props) {
  const { holding, currentPrice, currentValue, pnl, pnlPercent } = item;
  const pnlColor =
    pnl === null || pnl === 0 ? t.colors.textMuted : pnl > 0 ? t.colors.gain : t.colors.loss;

  return (
    <View style={styles.card}>
      <Pressable
        onPress={onPress}
        disabled={!onPress}
        style={({ pressed }) => [styles.top, pressed && onPress ? styles.pressed : null]}
        accessibilityRole={onPress ? 'button' : undefined}
        accessibilityLabel={`${holding.name}, ${holding.symbol}`}
      >
        <CoinLogo uri={holding.image} symbol={holding.symbol} />
        <View style={styles.names}>
          <Text style={styles.name} numberOfLines={1}>{holding.name}</Text>
          <Text style={styles.symbol}>{holding.symbol.toUpperCase()}</Text>
        </View>
        <View style={styles.values}>
          <Text style={[styles.value, currentValue === null && styles.muted]} numberOfLines={1}>
            {currentValue === null ? 'Цена недоступна' : formatMoney(currentValue, currency)}
          </Text>
          <Text style={[styles.pnl, { color: pnlColor }]} numberOfLines={1}>
            {pnl === null
              ? '—'
              : `${formatSignedMoney(pnl, currency)}${pnlPercent !== null ? ` (${formatPercent(pnlPercent)})` : ''}`}
          </Text>
        </View>
      </Pressable>

      <View style={styles.details}>
        <Detail label="Количество" value={formatQuantity(holding.quantity)} />
        <Detail label="Цена покупки" value={formatMoney(holding.avgBuyPrice, currency)} />
        <Detail
          label="Текущая цена"
          value={currentPrice === null ? '—' : formatMoney(currentPrice, currency)}
        />
      </View>

      <View style={styles.actions}>
        <Pressable onPress={onEdit} hitSlop={8} accessibilityRole="button" style={styles.action}>
          <Text style={styles.actionText}>Изменить</Text>
        </Pressable>
        <Pressable onPress={onDelete} hitSlop={8} accessibilityRole="button" style={styles.action}>
          <Text style={[styles.actionText, { color: t.colors.loss }]}>Удалить</Text>
        </Pressable>
      </View>
    </View>
  );
}

function Detail({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.detail}>
      <Text style={styles.detailLabel}>{label}</Text>
      <Text style={styles.detailValue} numberOfLines={1}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: t.colors.surface,
    borderRadius: t.radius.md,
    borderWidth: 1,
    borderColor: t.colors.border,
    padding: t.spacing.md,
    marginBottom: t.spacing.md,
  },
  pressed: { opacity: 0.7 },
  top: { flexDirection: 'row', alignItems: 'center' },
  names: { flex: 1, marginLeft: t.spacing.md, marginRight: t.spacing.sm },
  name: { color: t.colors.text, fontSize: 16, fontWeight: '600' },
  symbol: { color: t.colors.textMuted, fontSize: 13, marginTop: 2 },
  values: { alignItems: 'flex-end', maxWidth: '45%' },
  value: { color: t.colors.text, fontSize: 16, fontWeight: '600' },
  muted: { color: t.colors.textMuted, fontSize: 13, fontWeight: '500' },
  pnl: { fontSize: 13, marginTop: 2 },
  details: {
    flexDirection: 'row',
    marginTop: t.spacing.md,
    paddingTop: t.spacing.md,
    borderTopWidth: 1,
    borderTopColor: t.colors.border,
  },
  detail: { flex: 1 },
  detailLabel: { color: t.colors.textMuted, fontSize: 11 },
  detailValue: { color: t.colors.text, fontSize: 13, marginTop: 2 },
  actions: { flexDirection: 'row', justifyContent: 'flex-end', marginTop: t.spacing.sm },
  action: { paddingVertical: t.spacing.xs, paddingHorizontal: t.spacing.md },
  actionText: { color: t.colors.accent, fontSize: 14, fontWeight: '500' },
});
