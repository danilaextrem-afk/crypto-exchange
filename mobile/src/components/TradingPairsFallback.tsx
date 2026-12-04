import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { useAuth } from '../auth/AuthProvider';
import { colors, radius, spacing, typography } from '../theme';
import { tapHaptic } from '../ui/motion';

interface Props {
  onTrade: (symbol: string) => void;
  onRetry: () => void;
  query?: string;
}

export function TradingPairsFallback({ onTrade, onRetry, query = '' }: Props) {
  const { config } = useAuth();
  const pairs = config?.pairs;
  const search = query.trim().toUpperCase().replace(/\s|\//g, '');
  const visible = pairs?.filter((pair) => pair.symbol.includes(search)) ?? [];

  return (
    <View style={styles.panel}>
      <Text accessibilityRole="header" style={[typography.heading, styles.primary]}>Пары для практики</Text>
      <Text style={[typography.caption, styles.muted]}>
        {pairs?.length ? 'Обзор CoinGecko временно недоступен. Здесь пары учебного терминала.' : 'Рыночные данные временно недоступны.'}
      </Text>
      {visible.length === 0 && search !== '' ? <Text style={[typography.body, styles.muted]}>Пары по этому запросу не найдены.</Text> : null}
      {visible.map((pair) => (
        <Pressable
          key={pair.symbol}
          accessibilityRole="button"
          accessibilityLabel={`${pair.baseAsset}/${pair.quoteAsset}, спот DEMO`}
          onPressIn={() => tapHaptic('light')}
          onPress={() => onTrade(pair.symbol)}
          style={({ pressed }) => [styles.row, pressed && styles.pressed]}
        >
          <Text style={[typography.bodyStrong, styles.primary, styles.pair]}>{pair.baseAsset}/{pair.quoteAsset}</Text>
          <Text style={[typography.caption, styles.muted]}>DEMO</Text>
          <MaterialIcons name="chevron-right" size={21} color={colors.accent} />
        </Pressable>
      ))}
      <Pressable accessibilityRole="button" onPress={onRetry} style={({ pressed }) => [styles.retry, pressed && styles.pressed]}>
        <MaterialIcons name="refresh" size={18} color={colors.accent} />
        <Text style={[typography.bodyStrong, styles.accent]}>Обновить рынок</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { backgroundColor: colors.surface, borderColor: colors.hairlineStrong, borderWidth: 1, borderRadius: radius.lg, padding: spacing.lg, gap: spacing.md },
  primary: { color: colors.textPrimary },
  muted: { color: colors.textSecondary },
  accent: { color: colors.accent },
  row: { minHeight: 60, borderTopWidth: 1, borderTopColor: colors.hairlineStrong, flexDirection: 'row', alignItems: 'center', paddingVertical: spacing.sm, gap: spacing.sm },
  pair: { flex: 1 },
  retry: { minHeight: 44, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: spacing.xs, borderWidth: 1, borderColor: colors.hairlineStrong, borderRadius: radius.md },
  pressed: { opacity: 0.7 },
});
