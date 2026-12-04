import type { ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { colors, radius, sizes, spacing, typography } from '../theme';
import type { Coin } from '../types/market';
import { formatPercent, formatPrice } from '../utils/format';
import { ChangeBadge } from './ChangeBadge';
import { CoinIcon } from './CoinIcon';
import { PriceText } from './PriceText';

interface CoinCardProps {
  coin: Coin;
  /** Если не передан, карточка не нажимается (мёртвых кнопок нет). */
  onPress?: (coin: Coin) => void;
  showRank?: boolean;
  action?: ReactNode;
}

function CoinCardBody({ coin, showRank }: { coin: Coin; showRank: boolean }) {
  return (
    <>
      {showRank ? (
        <Text style={[typography.caption, styles.rank, { color: colors.textSecondary }]}>{coin.rank ?? '—'}</Text>
      ) : null}
      <CoinIcon imageUrl={coin.imageUrl} symbol={coin.symbol} />
      <View style={styles.names}>
        <Text numberOfLines={1} style={[typography.bodyStrong, { color: colors.textPrimary }]}>
          {coin.name}
        </Text>
        <Text style={[typography.caption, { color: colors.textSecondary }]}>{coin.symbol}</Text>
      </View>
      <View style={styles.values}>
        <PriceText value={coin.priceUsd} style={styles.alignRight} />
        <ChangeBadge percent={coin.change24hPercent} style={styles.badge} />
      </View>
    </>
  );
}

export function CoinCard({ coin, onPress, showRank = true, action }: CoinCardProps) {
  const label = `${coin.name}, цена ${formatPrice(coin.priceUsd)}, изменение за сутки ${formatPercent(coin.change24hPercent)}`;
  const body = <CoinCardBody coin={coin} showRank={showRank} />;
  const contentStyle = action ? styles.contentWithAction : styles.card;
  const content = onPress === undefined ? (
    <View accessibilityLabel={label} style={contentStyle}>{body}</View>
  ) : (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={() => onPress(coin)}
      style={({ pressed }) => [contentStyle, pressed && styles.pressed]}
    >
      {body}
    </Pressable>
  );
  return action ? <View style={styles.cardWithAction}>{content}{action}</View> : content;
}

const styles = StyleSheet.create({
  card: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.surface,
    borderColor: colors.hairline,
    borderWidth: 1,
    borderRadius: radius.xl,
    padding: spacing.md,
    marginHorizontal: sizes.screenPadding,
  },
  cardWithAction: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.surface,
    borderColor: colors.hairline,
    borderWidth: 1,
    borderRadius: radius.xl,
    marginHorizontal: sizes.screenPadding,
    overflow: 'hidden',
  },
  contentWithAction: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: spacing.sm,
    paddingLeft: spacing.md,
  },
  pressed: { backgroundColor: colors.surfaceElevated },
  rank: { width: 28, textAlign: 'center', marginRight: spacing.xs },
  names: { flex: 1, marginLeft: spacing.md, marginRight: spacing.sm },
  values: { alignItems: 'flex-end' },
  alignRight: { textAlign: 'right' },
  badge: { alignSelf: 'flex-end', marginTop: spacing.xs },
});
