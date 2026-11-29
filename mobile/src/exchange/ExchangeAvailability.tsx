import { useSyncExternalStore } from 'react';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { Button, LoadingState } from '../components';
import { getMarketDataFreshness, subscribeMarketDataFreshness } from '../api/marketData';
import { useMarketData } from '../providers/MarketsProvider';
import { formatPercent, formatPrice, formatTime } from '../utils/format';
import { colors, radius, spacing, typography } from '../theme';
import { Card, ListRow, Pill, SectionLabel } from '../ui/kit';
import { readable } from '../ui/layout';

type Icon = keyof typeof MaterialIcons.glyphMap;

export function TradingAvailability({ market, onMarket, onDemo, onFuturesDemo, onOpenCoin }: {
  market: 'spot' | 'futures';
  onMarket: () => void;
  onDemo: () => void;
  onFuturesDemo?: () => void;
  onOpenCoin: (id: string) => void;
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
      <ReferencePrices onOpenCoin={onOpenCoin} />
    </ScrollView>
  );
}

function ReferencePrices({ onOpenCoin }: { onOpenCoin: (id: string) => void }) {
  const market = useMarketData();
  const freshness = useSyncExternalStore(subscribeMarketDataFreshness, getMarketDataFreshness);
  const cached = freshness.stale || market.error !== null;
  const timestamp = freshness.stale
    ? freshness.dataTime === null ? null : new Date(freshness.dataTime)
    : market.updatedAt;
  const quotes = market.coins.slice(0, 4);
  return (
    <Card style={styles.reference}>
      <SectionLabel>Справочные цены</SectionLabel>
      <Text style={[typography.caption, styles.muted]}>
        CoinGecko · USD{cached && quotes.length > 0 ? ' · сохранённые данные' : ''}
        {timestamp !== null && quotes.length > 0 ? ` · ${formatTime(timestamp)}` : ''}
      </Text>
      {market.status === 'loading' ? <LoadingState message="Загружаем обзор рынка…" /> : null}
      {market.status === 'error' ? (
        <Button label="Обновить справочные цены" variant="secondary" onPress={market.reload} />
      ) : null}
      {market.status === 'ready' && quotes.length === 0 ? (
        <Text style={[typography.body, styles.muted]}>Котировок пока нет.</Text>
      ) : null}
      {quotes.map((coin) => (
        <ListRow key={coin.id} title={coin.name} subtitle={coin.symbol} onPress={() => onOpenCoin(coin.id)} right={
          <View style={styles.quote}>
            <Text style={[typography.bodyStrong, styles.text]}>{formatPrice(coin.priceUsd)}</Text>
            <Text style={[typography.caption, styles.muted]}>{formatPercent(coin.change24hPercent)} · 24 ч</Text>
          </View>
        } />
      ))}
    </Card>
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
  reference: { gap: spacing.sm },
  quote: { alignItems: 'flex-end', flexShrink: 1 },
  account: { minHeight: 55, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: spacing.sm, paddingVertical: spacing.sm },
  accountText: { flex: 1, minWidth: 120, gap: 2 },
});
