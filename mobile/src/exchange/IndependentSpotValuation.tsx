import { useState } from 'react';
import { Button } from '../components';
import { IndependentSpotPortfolioHistory } from './IndependentSpotPortfolioHistory';
import { StyleSheet, Text, View } from 'react-native';
import { spotPortfolioAllocation } from '../api/spotPortfolioAllocation';
import { IndependentSpotAllocationChart } from './IndependentSpotAllocationChart';
import { spotPortfolioValuation } from '../api/spotPortfolioValuation';
import type { SpotValuationSnapshot } from '../api/spotPortfolioValuation';
import { colors, spacing, typography } from '../theme';

const reason = {
  quote: 'Единица котировки',
  fresh: 'Цена последнего исполнения',
  missing: 'Исполнений по паре ещё нет',
  stale: 'Цена старше 24 часов · не учтено',
  future: 'Время сделки позже снимка · не учтено',
  zero: 'Нулевой баланс',
} as const;

const utc = (timestamp: number) => new Date(timestamp).toISOString().replace('T', ' ').replace('Z', ' UTC');

export function IndependentSpotValuation({ snapshot }: { snapshot: SpotValuationSnapshot }) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const valuation = spotPortfolioValuation(snapshot);
  if (valuation === null) return <Text style={styles.note}>Оценка портфеля недоступна на этой версии сервера.</Text>;
  return <View style={styles.section} testID="independent-spot-valuation">
    <Text style={styles.heading} accessibilityRole="header">{valuation.complete ? 'Ориентировочная стоимость портфеля' : 'Частичная оценка портфеля'}</Text>
    <Text style={styles.amount} selectable>{valuation.subtotal} {valuation.quoteAsset}</Text>
    <Text style={styles.note}>Снимок: {utc(valuation.serverTime)}. Тестовые единицы {valuation.quoteAsset}, не фиатные деньги.</Text>
    <Text style={styles.note}>Доступные + заблокированные активы, по последним исполненным сделкам не старше 24 часов. Это не цена продажи и не прибыль.</Text>
    {!valuation.complete && <Text style={styles.warning}>Не учтено активов без актуальной цены: {valuation.unpriced}. Сумма неполная.</Text>}
    <IndependentSpotAllocationChart allocation={spotPortfolioAllocation(valuation)} />
    <Button label={historyOpen ? 'Скрыть историю стоимости' : 'Показать историю стоимости'} variant="secondary" onPress={() => setHistoryOpen(open => !open)} />
    {historyOpen && <IndependentSpotPortfolioHistory key={JSON.stringify([valuation.quoteAsset, valuation.rows.map(row => row.asset).sort()])} />}
    {valuation.rows.map(row => <View key={row.asset} style={styles.row}>
      <View style={styles.line}><Text style={styles.heading}>{row.asset}</Text>
        <Text style={styles.heading} selectable>{row.value === null ? 'Не оценён' : row.value + ' ' + valuation.quoteAsset}</Text></View>
      <Text style={styles.note}>{reason[row.status]}</Text>
      {(row.status === 'fresh' || row.status === 'stale') && row.price !== null && row.executedAt !== null &&
        <Text style={styles.note}>Последняя цена: {row.price} {valuation.quoteAsset} · {utc(row.executedAt)}</Text>}
    </View>)}
  </View>;
}

const styles = StyleSheet.create({
  section: { borderTopWidth: 1, borderTopColor: colors.hairline, paddingTop: spacing.sm, gap: spacing.sm },
  heading: { ...typography.bodyStrong, color: colors.textPrimary },
  amount: { ...typography.bodyStrong, color: colors.textPrimary, fontVariant: ['tabular-nums'] },
  note: { ...typography.caption, color: colors.textSecondary, fontVariant: ['tabular-nums'] },
  warning: { ...typography.caption, color: colors.textPrimary },
  row: { gap: spacing.xs },
  line: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', gap: spacing.xs },
});
