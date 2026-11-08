import { useMemo, useState } from 'react';
import { FlatList, RefreshControl, StyleSheet, Text, View } from 'react-native';

import {
  CoinCard,
  EmptyState,
  ErrorState,
  LoadingState,
  Screen,
  ScreenHeader,
  SearchInput,
  SortBar,
} from '../components';
import { useMarketData } from '../providers/MarketsProvider';
import { describeMarketError } from '../services/marketApi';
import { colors, radius, sizes, spacing, typography } from '../theme';
import type { Coin, SortState } from '../types/market';
import { DEFAULT_SORT, filterCoins, sortCoins } from '../utils/coins';
import { formatTime } from '../utils/format';
import { readable } from '../ui/layout';

interface MarketsScreenProps {
  /** Открытие страницы монеты. Пока не передан — карточки не нажимаются. */
  onCoinPress?: (coin: Coin) => void;
}

export default function MarketsScreen({ onCoinPress }: MarketsScreenProps) {
  const { coins, status, isRefreshing, error, updatedAt, reload } = useMarketData();
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<SortState>(DEFAULT_SORT);

  const visibleCoins = useMemo(() => sortCoins(filterCoins(coins, query), sort), [coins, query, sort]);

  const subtitle =
    updatedAt === null ? 'Данные: CoinGecko' : `Данные: CoinGecko · обновлено в ${formatTime(updatedAt)}`;

  return (
    <Screen>
      <ScreenHeader title="Рынок" subtitle={subtitle} />
      {status === 'loading' ? <LoadingState message="Загружаем рынок…" /> : null}
      {status === 'error' ? (
        <ErrorState {...describeMarketError(error?.kind ?? 'network')} onRetry={reload} />
      ) : null}
      {status === 'ready' ? (
        <FlatList
          data={visibleCoins}
          keyExtractor={(coin) => coin.id}
          renderItem={({ item }) => <CoinCard coin={item} onPress={onCoinPress} />}
          ItemSeparatorComponent={Separator}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={[styles.listContent, readable]}
          refreshControl={
            <RefreshControl
              refreshing={isRefreshing}
              onRefresh={reload}
              tintColor={colors.accent}
              colors={[colors.accent]}
              progressBackgroundColor={colors.surfaceElevated}
            />
          }
          ListHeaderComponent={
            <View style={styles.header}>
              <View style={styles.search}>
                <SearchInput value={query} onChangeText={setQuery} />
              </View>
              <SortBar value={sort} onChange={setSort} />
              {error !== null ? (
                <View style={styles.banner}>
                  <Text style={[typography.caption, { color: colors.warning }]}>
                    Не удалось обновить данные. Показаны последние загруженные.
                  </Text>
                </View>
              ) : null}
            </View>
          }
          ListEmptyComponent={
            <EmptyState title="Ничего не найдено" message={`По запросу «${query.trim()}» монет нет. Проверьте написание.`} />
          }
        />
      ) : null}
    </Screen>
  );
}

function Separator() {
  return <View style={styles.separator} />;
}

const styles = StyleSheet.create({
  listContent: { paddingBottom: spacing.xxxl },
  header: { paddingBottom: spacing.md },
  search: { paddingHorizontal: sizes.screenPadding, marginBottom: spacing.md },
  banner: {
    marginHorizontal: sizes.screenPadding,
    marginTop: spacing.md,
    padding: spacing.md,
    borderRadius: radius.md,
    backgroundColor: colors.warningMuted,
  },
  separator: { height: spacing.sm },
});
