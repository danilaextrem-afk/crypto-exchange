import { useEffect, useRef } from 'react';
import { Animated, StyleSheet, Text, View } from 'react-native';

import type { PortfolioAnalytics, PortfolioConcentration } from '../api/contracts';
import { colors, numeric, palette, radius, spacing, typography } from '../theme';
import { Card, SectionLabel } from '../ui/kit';
import { useReduceMotion } from '../ui/motion';
import { formatDecimal, formatSignedPercent } from './format';

/**
 * Asset slices in neutral steps: lime is reserved for actions and mint/coral for P&L, so the
 * allocation never reads as profit or loss. Every slice is also named with its % in the legend —
 * the meaning never depends on colour alone (HIG → Accessibility).
 */
const SLICE = [palette.white, palette.graphite200, palette.graphite300, palette.graphite400, palette.graphite500];

const LEVEL: Record<PortfolioConcentration, { title: string; text: string }> = {
  none: { title: 'Нет позиций', text: 'Всё на счёте — в свободных средствах.' },
  low: { title: 'Низкая', text: 'Вложенная часть распределена между несколькими активами.' },
  moderate: { title: 'Умеренная', text: 'Заметная часть вложенного — в одном-двух активах.' },
  high: { title: 'Высокая', text: 'Вложенная часть счёта почти целиком в одном активе: её стоимость зависит от него одного.' },
  unknown: { title: 'Нельзя оценить', text: 'По одной из позиций нет живой цены, а мы не подставляем цены.' },
};

/** «Распределение и риск» of the DEMO account: shares, concentration, invested part. */
export function AllocationCard({ analytics, hidden }: { analytics: PortfolioAnalytics; hidden: boolean }) {
  const slices = analytics.allocation;
  const level = LEVEL[analytics.concentration];
  const summary = slices.map((s) => `${s.kind === 'cash' ? 'свободно' : s.asset} ${s.sharePercent === null ? 'доля неизвестна' : `${formatDecimal(s.sharePercent, 1, 0)}%`}`).join(', ');
  const allocationKey = analytics.complete ? slices.map((slice) => `${slice.asset}:${slice.sharePercent}`).join(',') : '';
  const scale = useRef(new Animated.Value(1)).current;
  const reduceMotion = useReduceMotion();
  useEffect(() => {
    if (reduceMotion || allocationKey === '') {
      scale.setValue(1);
      return;
    }
    scale.setValue(0.94);
    const animation = Animated.spring(scale, {
      toValue: 1,
      stiffness: 235,
      damping: 23,
      mass: 0.85,
      isInteraction: false,
      useNativeDriver: true,
    });
    animation.start();
    return () => animation.stop();
  }, [allocationKey, reduceMotion, scale]);
  let assetIndex = 0;

  return (
    <>
      <SectionLabel>Распределение и риск · DEMO</SectionLabel>
      <Card>
        <Animated.View accessible accessibilityLabel={`Распределение демо-счёта: ${summary}`} style={[styles.bar, { transform: [{ scaleX: scale }] }]}>
          {analytics.complete
            ? slices.map((s) => {
                const share = Number(s.sharePercent ?? '0');
                if (share <= 0) return null;
                const color = s.kind === 'cash' ? 'transparent' : (SLICE[Math.min(assetIndex++, SLICE.length - 1)] as string);
                return <View key={`${s.kind}-${s.asset}`} style={[styles.slice, { flex: share, backgroundColor: color }, s.kind === 'cash' && styles.cashSlice]} />;
              })
            : <View style={[styles.slice, styles.cashSlice, styles.flex]} />}
        </Animated.View>

        <View style={styles.legend}>
          {(() => {
            let i = 0;
            return slices.map((s) => {
              const swatch = s.kind === 'cash' ? null : (SLICE[Math.min(i++, SLICE.length - 1)] as string);
              return (
                <View key={`${s.kind}-${s.asset}`} style={styles.legendRow}>
                  <View style={[styles.swatch, swatch === null ? styles.cashSwatch : { backgroundColor: swatch }]} />
                  <Text style={[typography.body, styles.text, styles.flex]}>{s.kind === 'cash' ? `Свободно, ${s.asset}` : s.asset}</Text>
                  <Text style={[typography.bodyStrong, numeric, styles.text]}>
                    {s.sharePercent === null ? (s.value === null ? 'нет цены' : '—') : `${formatDecimal(s.sharePercent, 1, 0)}%`}
                  </Text>
                  <Text style={[typography.caption, numeric, styles.muted, styles.value]}>{hidden ? '••••' : s.value === null ? '—' : formatDecimal(s.value, 2, 2)}</Text>
                </View>
              );
            });
          })()}
        </View>

        <View style={styles.divider} />
        <View style={styles.riskRow}>
          <Text style={[typography.label, styles.muted]}>Концентрация вложений</Text>
          <Text style={[typography.bodyStrong, styles.text]}>{level.title}</Text>
        </View>
        <Text style={[typography.caption, styles.muted]}>{level.text}</Text>
        {analytics.largest !== null && analytics.largest.sharePercent !== null ? (
          <Text style={[typography.caption, styles.muted]}>
            Крупнейшая позиция: {analytics.largest.asset}, {formatDecimal(analytics.largest.sharePercent, 1, 0)}% счёта · индекс концентрации {analytics.concentrationIndex === null ? '—' : analytics.concentrationIndex.toLocaleString('ru-RU')} из 10 000
          </Text>
        ) : null}
        {analytics.investedPercent !== null && analytics.positions > 0 ? (
          <Text style={[typography.caption, styles.muted]}>
            В позициях {formatDecimal(analytics.investedPercent, 1, 0)}% счёта
            {analytics.unrealizedPnlPercent !== null && !hidden ? ` · результат открытых позиций ${formatSignedPercent(analytics.unrealizedPnlPercent)} к их стоимости` : ''}
          </Text>
        ) : null}
        <Text style={[typography.caption, styles.faint]}>
          Учебные показатели демо-счёта с виртуальными средствами. Это не совет и не оценка реальных активов.
        </Text>
      </Card>
    </>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  text: { color: colors.textPrimary },
  muted: { color: colors.textSecondary, marginTop: 2 },
  faint: { color: colors.textTertiary, marginTop: spacing.md },
  bar: { flexDirection: 'row', height: 12, borderRadius: radius.pill, overflow: 'hidden', gap: 2, backgroundColor: colors.surfaceElevated },
  slice: { height: 12 },
  cashSlice: { borderWidth: 1, borderColor: colors.borderStrong, borderRadius: radius.pill },
  legend: { marginTop: spacing.md, gap: spacing.sm },
  legendRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 28 },
  swatch: { width: 12, height: 12, borderRadius: 3 },
  cashSwatch: { borderWidth: 1, borderColor: colors.borderStrong },
  value: { minWidth: 84, textAlign: 'right' },
  divider: { height: StyleSheet.hairlineWidth, backgroundColor: colors.border, marginVertical: spacing.md },
  riskRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
});
