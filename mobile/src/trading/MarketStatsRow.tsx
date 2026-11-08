import { useEffect } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import type { MarketTicker24h } from '../api/contracts';
import { api } from '../api/runtime';
import { colors, numeric, spacing, typography } from '../theme';
import { formatDecimal } from './format';
import { useRemote } from './hooks';

const REFRESH_MS = 10_000;

/** Compact number: 1 234,5678 BTC → «1 234,57»; 74 074 074 USDT → «74,07 млн». Display only. */
export function compactAmount(value: string): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  if (n >= 1e9) return `${formatDecimal((n / 1e9).toFixed(2), 2, 2)} млрд`;
  if (n >= 1e6) return `${formatDecimal((n / 1e6).toFixed(2), 2, 2)} млн`;
  return formatDecimal(value, 2);
}

/**
 * 24h statistics of the pair (Bybit, no VeltriX spread): change, high, low, volume. One line of
 * four numbers that answers «how is the day going» before the user looks at the chart.
 */
export function MarketStatsRow({ symbol, baseAsset }: { symbol: string; baseAsset: string }) {
  const remote = useRemote<MarketTicker24h>(() => api.ticker(symbol), [symbol]);
  const reload = remote.reload;
  useEffect(() => {
    const timer = setInterval(() => void reload(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [reload]);
  const t = remote.data !== null && remote.data.symbol === symbol ? remote.data : null;
  if (t === null) return remote.error !== null ? <Text style={[typography.caption, styles.muted]}>Статистика за 24 часа недоступна</Text> : null;
  const change = Number(t.changePercent24h);
  const up = change >= 0;
  return (
    <View
      style={styles.row}
      accessible
      accessibilityLabel={`За 24 часа на Bybit: изменение ${up ? 'плюс' : 'минус'} ${Math.abs(change)}%, максимум ${t.high24h}, минимум ${t.low24h}, объём ${t.volume24h} ${baseAsset}${t.stale ? '. Данные устарели' : ''}`}
    >
      <Cell label="24ч" value={`${up ? '▲ +' : '▼ '}${formatDecimal(t.changePercent24h, 2, 2)}%`} color={up ? colors.positive : colors.negative} />
      <Cell label="Макс" value={formatDecimal(t.high24h, 2, 2)} />
      <Cell label="Мин" value={formatDecimal(t.low24h, 2, 2)} />
      <Cell label={`Объём ${baseAsset}`} value={compactAmount(t.volume24h)} />
      {t.stale ? <Text style={[typography.caption, styles.stale]}>копия</Text> : null}
    </View>
  );
}

function Cell({ label, value, color = colors.textPrimary }: { label: string; value: string; color?: string }) {
  return (
    <View style={styles.cell}>
      <Text style={[typography.caption, styles.muted]} numberOfLines={1}>
        {label}
      </Text>
      <Text style={[typography.caption, numeric, styles.value, { color }]} numberOfLines={1}>
        {value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', gap: spacing.sm, alignItems: 'flex-end' },
  cell: { flex: 1, gap: 2 },
  value: { fontWeight: '600' },
  muted: { color: colors.textTertiary },
  stale: { color: colors.warning },
});
