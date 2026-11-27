import { memo } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { formatPrice } from '../format';
import { dashboardColors, dashboardSpacing } from '../theme';
import type { DashboardCoin } from '../types';
import { ChangePill } from './ChangePill';
import { CoinAvatar } from './CoinAvatar';

interface CoinListRowProps {
  coin: DashboardCoin;
  onPress?: (coinId: string) => void;
  isLast?: boolean;
}

export const CoinListRow = memo(function CoinListRow({ coin, onPress, isLast = false }: CoinListRowProps) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${coin.name}, ${formatPrice(coin.priceUsd)}`}
      disabled={onPress === undefined}
      onPress={() => onPress?.(coin.id)}
      style={({ pressed }) => [styles.row, !isLast && styles.divider, pressed && styles.pressed]}
    >
      <CoinAvatar imageUrl={coin.imageUrl} symbol={coin.symbol} size={42} />
      <View style={styles.main}>
        <Text style={styles.name} numberOfLines={1}>
          {coin.name}
        </Text>
        <Text style={styles.symbol} numberOfLines={1}>
          {coin.symbol}
        </Text>
      </View>
      <View style={styles.right}>
        <Text style={styles.price}>{formatPrice(coin.priceUsd)}</Text>
        <ChangePill percent={coin.change24hPercent} />
      </View>
    </Pressable>
  );
});

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', paddingVertical: dashboardSpacing.md },
  divider: { borderBottomColor: dashboardColors.border, borderBottomWidth: StyleSheet.hairlineWidth },
  pressed: { opacity: 0.6 },
  main: { flex: 1, marginHorizontal: dashboardSpacing.md },
  name: { color: dashboardColors.textPrimary, fontSize: 16, fontWeight: '700' },
  symbol: { color: dashboardColors.textSecondary, fontSize: 12, marginTop: 2 },
  right: { alignItems: 'flex-end' },
  price: { color: dashboardColors.textPrimary, fontSize: 16, fontWeight: '700', marginBottom: 4, fontVariant: ['tabular-nums'] },
});
