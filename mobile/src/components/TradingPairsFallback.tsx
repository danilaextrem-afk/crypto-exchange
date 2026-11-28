import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { useEffect } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { api } from '../api/runtime';
import { useAuth } from '../auth/AuthProvider';
import { colors, numeric, radius, spacing, typography } from '../theme';
import { formatDecimal, formatSignedPercent, signOf } from '../trading/format';
import { useRemote } from '../trading/hooks';
import { tapHaptic } from '../ui/motion';

interface Props {
  onTrade: (symbol: string) => void;
  onRetry: () => void;
  query?: string;
}

export function TradingPairsFallback({ onTrade, onRetry, query = '' }: Props) {
  const { config } = useAuth();
  const pairs = config?.pairs;
  const quotes = useRemote(async () => {
    const configured = pairs ?? [];
    const results = await Promise.allSettled(configured.map((pair) => api.ticker(pair.symbol)));
    return new Map(results.flatMap((result) => result.status === 'fulfilled' ? [[result.value.symbol, result.value] as const] : []));
  }, [pairs]);
  const { reload } = quotes;
  useEffect(() => {
    const timer = setInterval(() => void reload(), 30_000);
    return () => clearInterval(timer);
  }, [reload]);

  const search = query.trim().toUpperCase().replace(/\s|\//g, '');
  const visible = pairs?.filter((pair) => pair.symbol.includes(search)) ?? [];

  return (
    <View style={styles.panel}>
      <View style={styles.heading}>
        <Text accessibilityRole="header" style={[typography.heading, styles.primary]}>Торговые пары</Text>
        {quotes.loading ? <ActivityIndicator accessibilityLabel="Загружаем котировки" color={colors.accent} /> : null}
      </View>
      <Text style={[typography.caption, styles.muted]}>
        {pairs?.length ? 'Обзор CoinGecko временно недоступен. Здесь пары учебного терминала.' : 'Рыночные данные временно недоступны.'}
      </Text>
      {visible.length === 0 && search !== '' ? <Text style={[typography.body, styles.muted]}>Пары по этому запросу не найдены.</Text> : null}
      {visible.map((pair) => {
        const ticker = quotes.data?.get(pair.symbol);
        const time = ticker === undefined ? '' : new Date(ticker.fetchedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        return (
          <Pressable
            key={pair.symbol}
            accessibilityRole="button"
            accessibilityHint="Открывает учебный терминал"
            onPressIn={() => tapHaptic('light')}
            onPress={() => onTrade(pair.symbol)}
            style={({ pressed }) => [styles.row, pressed && styles.pressed]}
          >
            <View style={styles.pair}>
              <Text style={[typography.bodyStrong, styles.primary]}>{pair.baseAsset}/{pair.quoteAsset}</Text>
              <Text style={[typography.caption, styles.muted]}>
                {ticker === undefined ? 'Котировка недоступна' : `${ticker.source === 'bybit' ? 'Bybit' : 'Симуляция'} · ${time}${ticker.stale ? ' · устарела' : ''}`}
              </Text>
            </View>
            {ticker === undefined ? null : (
              <View style={styles.price}>
                <Text style={[typography.bodyStrong, numeric, styles.primary]}>{formatDecimal(ticker.lastPrice)} {pair.quoteAsset}</Text>
                <Text style={[typography.caption, numeric, { color: signOf(ticker.changePercent24h) < 0 ? colors.negative : colors.positive }]}>
                  {formatSignedPercent(ticker.changePercent24h)} за 24 ч
                </Text>
              </View>
            )}
            <MaterialIcons name="chevron-right" size={21} color={colors.accent} />
          </Pressable>
        );
      })}
      <Pressable accessibilityRole="button" onPress={() => { void reload(); onRetry(); }} style={({ pressed }) => [styles.retry, pressed && styles.pressed]}>
        <MaterialIcons name="refresh" size={18} color={colors.accent} />
        <Text style={[typography.bodyStrong, styles.accent]}>Обновить рынок</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { backgroundColor: colors.surface, borderColor: colors.hairlineStrong, borderWidth: 1, borderRadius: radius.lg, padding: spacing.lg, gap: spacing.md },
  heading: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  primary: { color: colors.textPrimary },
  muted: { color: colors.textSecondary },
  accent: { color: colors.accent },
  row: { minHeight: 60, borderTopWidth: 1, borderTopColor: colors.hairlineStrong, flexDirection: 'row', alignItems: 'center', paddingVertical: spacing.sm, gap: spacing.sm },
  pair: { flex: 1, gap: 3 },
  price: { flexShrink: 1, alignItems: 'flex-end', gap: 3 },
  retry: { minHeight: 44, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: spacing.xs, borderWidth: 1, borderColor: colors.hairlineStrong, borderRadius: radius.md },
  pressed: { opacity: 0.7 },
});
