import type { ReactNode } from 'react';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { colors, numeric, radius, sizes, spacing, typography } from '../theme';
import { useLayout } from '../ui/layout';
import type { Coin } from '../types/market';
import { formatCompactUsd, formatPercent, formatPrice } from '../utils/format';
import { CoinIcon } from './CoinIcon';

/**
 * Desktop market table (≥ 1024 px). Columns are the questions a trader asks in order: what is it,
 * what does it cost, how did it move today and this week, where in today's range is it, how much is
 * traded, how big is it. Missing data is «—», never zero. Growth/decline carry ▲/▼, not colour alone.
 */
const COLS = { rank: 40, coin: 2.2, price: 1.2, ch: 0.9, range: 1.4, volume: 1.1, cap: 1.2, go: 28 } as const;

export function CoinTableHeader({ hasAction = false }: { hasAction?: boolean }) {
  const wideTable = useLayout().width >= 1180;
  const h = (label: string, flex: number, align: 'left' | 'right' = 'right') => (
    <Text style={[typography.micro, styles.head, { flex, textAlign: align }]} numberOfLines={1}>
      {label}
    </Text>
  );
  return (
    <View style={[styles.row, styles.headRow]} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <Text style={[typography.micro, styles.head, { width: COLS.rank }]}>#</Text>
      {h('Монета', COLS.coin, 'left')}
      {h('Цена', COLS.price)}
      {h('24ч', COLS.ch)}
      {h('7д', COLS.ch)}
      {wideTable ? h('Диапазон 24ч', COLS.range) : null}
      {h('Объём 24ч', COLS.volume)}
      {h('Капитализация', COLS.cap)}
      <View style={{ width: COLS.go }} />
      {hasAction ? <View style={{ width: sizes.touchTarget }} /> : null}
    </View>
  );
}

function Change({ value }: { value: number | null | undefined }) {
  if (value === null || value === undefined) return <Text style={[typography.tableCell, numeric, styles.cellRight, { flex: COLS.ch, color: colors.textTertiary }]}>—</Text>;
  const up = value >= 0;
  return (
    <Text style={[typography.tableCell, numeric, styles.cellRight, { flex: COLS.ch, color: up ? colors.positive : colors.negative }]} numberOfLines={1}>
      {up ? '▲ ' : '▼ '}
      {formatPercent(Math.abs(value), false)}
    </Text>
  );
}

/** Where the price sits between today's low and high: a thin track with a marker. */
function Range({ coin }: { coin: Coin }) {
  const low = coin.low24hUsd ?? null;
  const high = coin.high24hUsd ?? null;
  const price = coin.priceUsd;
  if (low === null || high === null || price === null || high <= low) return <Text style={[typography.tableCell, styles.cellRight, { flex: COLS.range, color: colors.textTertiary }]}>—</Text>;
  const at = Math.min(1, Math.max(0, (price - low) / (high - low)));
  return (
    <View style={[styles.range, { flex: COLS.range }]} accessible accessibilityLabel={`За 24 часа от ${formatPrice(low)} до ${formatPrice(high)}`}>
      <View style={styles.track}>
        <View style={[styles.trackFill, { width: `${at * 100}%` }]} />
        <View style={[styles.marker, { left: `${at * 100}%` }]} />
      </View>
      <View style={styles.rangeLabels}>
        <Text style={[styles.tiny, numeric]}>{formatPrice(low)}</Text>
        <Text style={[styles.tiny, numeric]}>{formatPrice(high)}</Text>
      </View>
    </View>
  );
}

export function CoinTableRow({ coin, onPress, action }: { coin: Coin; onPress?: (coin: Coin) => void; action?: ReactNode }) {
  // Below 1180 px the 24h range column gives way, so no header is cut.
  const wideTable = useLayout().width >= 1180;
  const label = `${coin.name}, цена ${formatPrice(coin.priceUsd)}, за сутки ${formatPercent(coin.change24hPercent)}`;
  const body = (
    <>
      <Text style={[typography.caption, numeric, styles.rank]}>{coin.rank ?? '—'}</Text>
      <View style={[styles.coin, { flex: COLS.coin }]}>
        <CoinIcon imageUrl={coin.imageUrl} symbol={coin.symbol} size={30} />
        <View style={styles.names}>
          <Text numberOfLines={1} style={[typography.bodyStrong, styles.text]}>
            {coin.name}
          </Text>
          <Text style={[typography.caption, styles.muted]}>{coin.symbol}</Text>
        </View>
      </View>
      <Text style={[typography.tableCell, numeric, styles.cellRight, styles.text, styles.price, { flex: COLS.price }]} numberOfLines={1}>
        {formatPrice(coin.priceUsd)}
      </Text>
      <Change value={coin.change24hPercent} />
      <Change value={coin.change7dPercent} />
      {wideTable ? <Range coin={coin} /> : null}
      <Text style={[typography.tableCell, numeric, styles.cellRight, styles.muted, { flex: COLS.volume }]} numberOfLines={1}>
        {formatCompactUsd(coin.volume24hUsd)}
      </Text>
      <Text style={[typography.tableCell, numeric, styles.cellRight, styles.muted, { flex: COLS.cap }]} numberOfLines={1}>
        {formatCompactUsd(coin.marketCapUsd)}
      </Text>
      <View style={{ width: COLS.go, alignItems: 'flex-end' }}>{onPress ? <MaterialIcons name="chevron-right" size={18} color={colors.textTertiary} /> : null}</View>
    </>
  );
  const rowStyle = action ? styles.rowWithAction : styles.row;
  const content = onPress === undefined ? (
    <View style={rowStyle} accessibilityLabel={label}>{body}</View>
  ) : (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={() => onPress(coin)} style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [rowStyle, (pressed || hovered) && styles.rowHover]}>
      {body}
    </Pressable>
  );
  return action ? <View style={styles.actionRow}>{content}{action}</View> : content;
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, minHeight: 56, paddingHorizontal: spacing.md, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.hairline },
  rowWithAction: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: spacing.md, minHeight: 56 },
  actionRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, paddingHorizontal: spacing.md, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.hairline },
  rowHover: { backgroundColor: colors.surfaceElevated },
  headRow: { minHeight: 36, borderBottomColor: colors.hairlineStrong },
  head: { color: colors.textTertiary },
  rank: { width: COLS.rank, color: colors.textTertiary },
  coin: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minWidth: 0 },
  names: { flexShrink: 1 },
  text: { color: colors.textPrimary },
  muted: { color: colors.textSecondary },
  price: { fontWeight: '700' },
  cellRight: { textAlign: 'right' },
  range: { gap: 4, paddingLeft: spacing.md },
  track: { height: 4, borderRadius: radius.pill, backgroundColor: colors.surfaceHigh, overflow: 'visible' },
  trackFill: { height: 4, borderRadius: radius.pill, backgroundColor: 'rgba(198, 255, 0, 0.35)' },
  marker: { position: 'absolute', top: -3, width: 2, height: 10, marginLeft: -1, borderRadius: 1, backgroundColor: colors.accent },
  rangeLabels: { flexDirection: 'row', justifyContent: 'space-between' },
  tiny: { fontSize: 11, lineHeight: 14, color: colors.textTertiary },
});
