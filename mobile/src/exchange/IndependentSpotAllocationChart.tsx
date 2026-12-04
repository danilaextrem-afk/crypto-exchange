import { StyleSheet, Text, View } from 'react-native';
import type { spotPortfolioAllocation } from '../api/spotPortfolioAllocation';
import { colors, radius, spacing, typography } from '../theme';

type Allocation = NonNullable<ReturnType<typeof spotPortfolioAllocation>>;

// Categorical palette, not price-direction colors. A legend carries the same information as color.
const palette = ['#7FB0FF', '#B18CFF', '#F5C451', '#5CC8FF', '#E7A8DC', '#A4D8C2', '#E5A587', '#8F9FE0', '#D8DCA1'] as const;
const color = (index: number) => palette[index % palette.length] ?? colors.textSecondary;
function percent(segment: Allocation['segments'][number]): string {
  return segment.belowOneBasisPoint ? 'менее 0,01%' : (segment.basisPoints / 100).toFixed(2).replace('.', ',') + '%';
}

export function IndependentSpotAllocationChart({ allocation }: { allocation: Allocation | null }) {
  return <View style={styles.section} testID="independent-spot-allocation">
    <Text style={styles.heading} accessibilityRole="header">Распределение активов</Text>
    {allocation === null ? <Text style={styles.note}>Нет положительной оценённой стоимости для построения диаграммы.</Text> : <>
      <Text style={styles.note}>{allocation.complete ? 'Доли от оценённой стоимости портфеля.' : 'Доли только от оценённой части портфеля, не от всех активов.'} Проценты округлены.</Text>
      <View style={styles.track} accessible={false} testID="independent-spot-allocation-bar">
        {allocation.segments.filter(segment => segment.basisPoints > 0).map(segment =>
          <View key={segment.asset} style={{ flexBasis: 0, flexGrow: segment.basisPoints, backgroundColor: color(segment.colorIndex) }} />)}
      </View>
      {allocation.segments.map(segment => <View key={segment.asset} style={styles.legendRow} accessible
        accessibilityLabel={`${segment.asset}, доля ${percent(segment)}, стоимость ${segment.value} ${allocation.quoteAsset}`}>
        <View style={styles.asset}><View style={[styles.dot, { backgroundColor: color(segment.colorIndex) }]} />
          <Text style={styles.heading}>{segment.asset}</Text></View>
        <View style={styles.numbers}>
          <Text style={styles.heading}>{percent(segment)}</Text>
          <Text style={styles.note}>{segment.value} {allocation.quoteAsset}</Text>
        </View>
      </View>)}
      {!allocation.complete && <Text style={styles.warning}>Вне диаграммы (нет актуальной цены): {allocation.unpricedAssets.join(', ')}.</Text>}
    </>}
  </View>;
}
const styles = StyleSheet.create({
  section: { borderTopWidth: 1, borderTopColor: colors.hairline, paddingTop: spacing.sm, gap: spacing.sm },
  heading: { ...typography.bodyStrong, color: colors.textPrimary, fontVariant: ['tabular-nums'] },
  note: { ...typography.caption, color: colors.textSecondary, fontVariant: ['tabular-nums'] },
  warning: { ...typography.caption, color: colors.warning },
  track: { flexDirection: 'row', height: 18, borderRadius: radius.pill, overflow: 'hidden', backgroundColor: colors.surfaceHigh },
  legendRow: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', gap: spacing.sm },
  asset: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  dot: { width: 10, height: 10, borderRadius: radius.pill },
  numbers: { alignItems: 'flex-end', flexShrink: 1 },
});
