import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { Button } from '../components';
import { colors, radius, spacing, typography } from '../theme';
import { Card, Pill, SectionLabel } from '../ui/kit';
import { readable } from '../ui/layout';

type Icon = keyof typeof MaterialIcons.glyphMap;

export function TradingAvailability({ market, onMarket, onDemo, onFuturesDemo }: {
  market: 'spot' | 'futures';
  onMarket: () => void;
  onDemo: () => void;
  onFuturesDemo?: () => void;
}) {
  const spot = market === 'spot';
  return (
    <ScrollView contentContainerStyle={[styles.content, readable]}>
      <AvailabilityCard
        icon={spot ? 'candlestick-chart' : 'show-chart'}
        title={spot ? 'Спот VeltriX' : 'Фьючерсы VeltriX'}
        description={spot
          ? 'Торговля и собственный стакан станут доступны после подключения торгового ядра VeltriX.'
          : 'Торговля контрактами и маржинальные операции VeltriX пока закрыты.'}
      />
      <View style={styles.actions}>
        <Button label="Обзор рынка" variant="secondary" onPress={onMarket} />
        {spot || onFuturesDemo === undefined
          ? <Button label="Открыть спот DEMO" onPress={onDemo} />
          : <Button label="Открыть фьючерсы DEMO" onPress={onFuturesDemo} />}
      </View>
    </ScrollView>
  );
}

const ACCOUNTS = [
  { title: 'Основной', description: 'Депозиты и выводы', icon: 'account-balance-wallet' },
  { title: 'Спот', description: 'Средства для спотовых сделок', icon: 'candlestick-chart' },
  { title: 'Фьючерсы', description: 'Маржа и расчёты по контрактам', icon: 'show-chart' },
] as const;

export function WalletAvailability({ onDemo }: { onDemo: () => void }) {
  return (
    <ScrollView contentContainerStyle={[styles.content, readable]}>
      <AvailabilityCard icon="account-balance-wallet" title="Активы VeltriX" description="Реальные счета, пополнения, выводы и переводы пока недоступны." />
      <SectionLabel>Счета</SectionLabel>
      <Card>
        {ACCOUNTS.map((account) => (
          <View key={account.title} style={styles.account}>
            <MaterialIcons name={account.icon} size={22} color={colors.textSecondary} />
            <View style={styles.accountText}>
              <Text style={[typography.bodyStrong, styles.text]}>{account.title}</Text>
              <Text style={[typography.caption, styles.muted]}>{account.description}</Text>
            </View>
            <Text style={[typography.caption, styles.muted]}>Закрыт</Text>
          </View>
        ))}
      </Card>
      <Button label="Открыть демо-портфель" variant="secondary" onPress={onDemo} />
    </ScrollView>
  );
}

function AvailabilityCard({ icon, title, description }: { icon: Icon; title: string; description: string }) {
  return (
    <Card style={styles.card}>
      <View style={styles.top}>
        <View style={styles.icon}><MaterialIcons name={icon} size={25} color={colors.accent} /></View>
        <Pill label="Пока недоступно" tone="warning" />
      </View>
      <Text accessibilityRole="header" style={[typography.title, styles.text]}>{title}</Text>
      <Text style={[typography.body, styles.muted]}>{description}</Text>
    </Card>
  );
}

const styles = StyleSheet.create({
  content: { padding: spacing.lg, paddingBottom: spacing.xxl, gap: spacing.md },
  actions: { gap: spacing.sm },
  card: { gap: spacing.md, padding: spacing.xl },
  top: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: spacing.sm },
  icon: { padding: spacing.md, borderRadius: radius.md, backgroundColor: colors.accentSoft },
  text: { color: colors.textPrimary },
  muted: { color: colors.textSecondary },
  account: { minHeight: 55, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: spacing.sm, paddingVertical: spacing.sm },
  accountText: { flex: 1, minWidth: 120, gap: 2 },
});
