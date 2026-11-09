import { useFocusEffect } from 'expo-router';
import { useCallback, useRef } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { api } from '../api/runtime';
import { useSettings } from '../auth/AuthProvider';
import { DemoBadge } from '../components';
import { colors, elevation, numeric, radius, spacing, typography } from '../theme';
import { Amount } from '../ui/kit';
import { formatDecimal, formatSigned, formatSignedPercent, signOf } from './format';
import { useRemote } from './hooks';

/** Dashboard header: value and result of the DEMO account, one tap to the portfolio. */
export function DemoSummaryCard({ onPress }: { onPress: () => void }) {
  const hidden = useSettings().hideBalances;
  const portfolio = useRemote(() => api.portfolio(), []);
  const { reload } = portfolio;
  // Refresh when the user comes back to the dashboard (after a trade, say). The first focus is the
  // mount itself, which useRemote already loads.
  const firstFocus = useRef(true);
  useFocusEffect(
    useCallback(() => {
      if (firstFocus.current) {
        firstFocus.current = false;
        return;
      }
      void reload();
    }, [reload]),
  );
  const p = portfolio.data;
  const pnl = p?.totals.totalPnl ?? null;
  const color = signOf(pnl) > 0 ? colors.positive : signOf(pnl) < 0 ? colors.negative : colors.textSecondary;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel="Открыть портфель" onPress={onPress} style={({ pressed }) => [styles.card, pressed && styles.pressed]}>
      <View style={styles.row}>
        <Text style={[typography.label, styles.muted]}>Демо-счёт</Text>
        <DemoBadge />
      </View>
      {p === null ? (
        <Text style={[typography.body, styles.muted]}>{portfolio.error !== null ? 'Портфель не загрузился — нажмите, чтобы открыть' : 'Загружаем…'}</Text>
      ) : (
        <>
          <Amount text={p.totals.equity === null ? '—' : formatDecimal(p.totals.equity, 2, 2)} suffix={p.quoteAsset} size="display" hidden={hidden} />
          <Text style={[typography.caption, numeric, { color }]}>
            {pnl === null ? 'Нет живой цены по одной из позиций' : hidden ? '••••' : `${formatSigned(pnl)} ${p.quoteAsset} · ${formatSignedPercent(p.totals.totalPnlPercent)} · позиций: ${p.positions.filter((x) => x.quantity !== '0').length}`}
          </Text>
        </>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: { backgroundColor: colors.surface, borderRadius: radius.xl, borderWidth: 1, borderColor: colors.accentBorder, padding: spacing.lg, marginBottom: spacing.lg, gap: spacing.xs, boxShadow: `${elevation.panel}, ${elevation.glowSoft}` },
  pressed: { opacity: 0.85 },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: spacing.xs },
  muted: { color: colors.textSecondary },
});
