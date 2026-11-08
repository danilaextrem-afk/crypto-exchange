import { useMemo } from 'react';
import { RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';

import { CoinCard, ErrorState, LoadingState, Screen, ScreenHeader } from '../components';
import { useMarketData } from '../providers/MarketsProvider';
import { describeMarketError } from '../services/marketApi';
import { brand, colors, sizes, spacing, typography } from '../theme';
import type { Coin } from '../types/market';
import { DEFAULT_SORT, getMovers, sortCoins } from '../utils/coins';
import { readable } from '../ui/layout';

interface HomeScreenProps {
  /** Открытие страницы монеты. Пока не передан — карточки не нажимаются. */
  onCoinPress?: (coin: Coin) => void;
}

interface SectionProps {
  title: string;
  coins: readonly Coin[];
  emptyText: string;
  onCoinPress?: (coin: Coin) => void;
  showRank?: boolean;
}

function Section({ title, coins, emptyText, onCoinPress, showRank = false }: SectionProps) {
  return (
    <View style={styles.section}>
      <Text accessibilityRole="header" style={[typography.heading, styles.sectionTitle, { color: colors.textPrimary }]}>
        {title}
      </Text>
      {coins.length === 0 ? (
        <Text style={[typography.caption, styles.empty, { color: colors.textSecondary }]}>{emptyText}</Text>
      ) : (
        coins.map((coin) => (
          <View key={coin.id} style={styles.item}>
            <CoinCard coin={coin} onPress={onCoinPress} showRank={showRank} />
          </View>
        ))
      )}
    </View>
  );
}

export default function HomeScreen({ onCoinPress }: HomeScreenProps) {
  const { coins, status, isRefreshing, error, reload } = useMarketData();

  const topByCap = useMemo(() => sortCoins(coins, DEFAULT_SORT).slice(0, 5), [coins]);
  const movers = useMemo(() => getMovers(coins, 3), [coins]);

  return (
    <Screen>
      <ScreenHeader title={brand.name} subtitle={brand.tagline} />
      {status === 'loading' ? <LoadingState message="Загружаем рынок…" /> : null}
      {status === 'error' ? (
        <ErrorState {...describeMarketError(error?.kind ?? 'network')} onRetry={reload} />
      ) : null}
      {status === 'ready' ? (
        <ScrollView
          contentContainerStyle={[styles.content, readable]}
          refreshControl={
            <RefreshControl
              refreshing={isRefreshing}
              onRefresh={reload}
              tintColor={colors.accent}
              colors={[colors.accent]}
              progressBackgroundColor={colors.surfaceElevated}
            />
          }
        >
          <Section title="Топ по капитализации" coins={topByCap} emptyText="Нет данных." onCoinPress={onCoinPress} showRank />
          <Section
            title="Лидеры роста за 24 ч"
            coins={movers.gainers}
            emptyText="Сейчас среди загруженных монет нет растущих."
            onCoinPress={onCoinPress}
          />
          <Section
            title="Лидеры падения за 24 ч"
            coins={movers.losers}
            emptyText="Сейчас среди загруженных монет нет падающих."
            onCoinPress={onCoinPress}
          />
          <Text style={[typography.caption, styles.footnote, { color: colors.textSecondary }]}>
            Рыночные данные: CoinGecko и Bybit. Все сделки — DEMO, с виртуальными средствами, без реальных денег.
          </Text>
        </ScrollView>
      ) : null}
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: { paddingBottom: spacing.xxxl },
  section: { marginTop: spacing.lg },
  sectionTitle: { paddingHorizontal: sizes.screenPadding, marginBottom: spacing.sm },
  item: { marginBottom: spacing.sm },
  empty: { paddingHorizontal: sizes.screenPadding },
  footnote: { paddingHorizontal: sizes.screenPadding, marginTop: spacing.xl },
});
