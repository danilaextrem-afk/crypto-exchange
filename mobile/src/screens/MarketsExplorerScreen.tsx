import { Fragment, ReactNode, useMemo, useState } from 'react';
import { FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from 'react-native';

import { CoinCard, EmptyState, ErrorState, FavoriteButton, LoadingState, Screen, ScreenHeader, SearchInput } from '../components';
import { CategoryChips } from '../components/CategoryChips';
import { ExplorerSortBar } from '../components/ExplorerSortBar';
import { FilterPanel } from '../components/FilterPanel';
import { useCategories } from '../hooks/useCategories';
import { useFavoriteCoins } from '../hooks/useFavoriteCoins';
import { useCategoryMarkets } from '../hooks/useCategoryMarkets';
import { useFavorites } from '../providers/FavoritesProvider';
import { useMarketData } from '../providers/MarketsProvider';
import { DEFAULT_PER_PAGE, describeMarketError, MarketApiError } from '../services/marketApi';
import { colors, radius, sizes, spacing, typography } from '../theme';
import type { Coin } from '../types/market';
import {
  countActiveFilters,
  DEFAULT_EXPLORER_SORT,
  EMPTY_FILTER_FORM,
  exploreCoins,
  ExplorerSort,
  FilterForm,
  getFilterWarnings,
  parseFilterForm,
} from '../utils/explorer';
import { formatPercent, formatTime } from '../utils/format';
import { readable, useLayout } from '../ui/layout';
import { MetricPill, FeatureCard } from '../ui/kit';
import { CoinTableHeader, CoinTableRow } from '../components/CoinTableRow';
import { MarketPulse } from './MarketPulse';
import { TradingPairsFallback } from '../components/TradingPairsFallback';

const ALL_KEY = 'all';
const FAVORITES_KEY = 'account-watchlist';
const BASE_CATEGORIES = [
  { key: ALL_KEY, label: 'Все монеты' },
  { key: FAVORITES_KEY, label: 'Избранное' },
];

interface MarketsExplorerScreenProps {
  embedded?: boolean;
  /** Открытие страницы монеты. */
  onCoinPress?: (coin: Coin) => void;
  onOpenTrade?: (symbol: string) => void;
}

/** Откуда сейчас берутся монеты: общий список рынка или выбранная категория. */
interface DataSource {
  readonly status: 'loading' | 'ready' | 'error';
  readonly coins: readonly Coin[];
  readonly error: MarketApiError | null;
  readonly updatedAt: Date | null;
  readonly isRefreshing: boolean;
  readonly reload: () => void;
}

export default function MarketsExplorerScreen({ embedded, onCoinPress, onOpenTrade }: MarketsExplorerScreenProps) {
  const Container = embedded ? Fragment : Screen;
  const market = useMarketData();
  const { desktop } = useLayout();
  const categories = useCategories();

  const [categoryKey, setCategoryKey] = useState<string>(ALL_KEY);
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<ExplorerSort>(DEFAULT_EXPLORER_SORT);
  const [form, setForm] = useState<FilterForm>(EMPTY_FILTER_FORM);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const favorites = useFavorites();
  const favoritesOnly = categoryKey === FAVORITES_KEY;
  const favoriteCoins = useFavoriteCoins(favoritesOnly);
  const favoriteIds = useMemo(() => new Set(favorites.favoriteIds), [favorites.favoriteIds]);

  const selectedCategory = useMemo(
    () => categories.resolved?.available.find((category) => category.key === categoryKey) ?? null,
    [categories.resolved, categoryKey],
  );
  const categoryMarket = useCategoryMarkets(selectedCategory === null ? null : selectedCategory.categoryId);

  // «Все монеты» используют уже загруженный общий список: лишнего запроса нет.
  const marketSource: DataSource =
    selectedCategory === null
      ? {
          status: market.status,
          coins: market.coins,
          error: market.error,
          updatedAt: market.updatedAt,
          isRefreshing: market.isRefreshing,
          reload: market.reload,
        }
      : {
          status: categoryMarket.status === 'idle' ? 'loading' : categoryMarket.status,
          coins: categoryMarket.coins,
          error: categoryMarket.error,
          updatedAt: categoryMarket.updatedAt,
          isRefreshing: categoryMarket.isRefreshing,
          reload: categoryMarket.reload,
        };

  const source: DataSource = favoritesOnly
    ? { ...favoriteCoins, status: favoriteCoins.status === 'empty' ? 'ready' : favoriteCoins.status, updatedAt: null }
    : marketSource;

  const parsed = useMemo(() => parseFilterForm(form), [form]);
  const activeCount = countActiveFilters(parsed.filters);
  const warnings = useMemo(() => getFilterWarnings(parsed.filters), [parsed.filters]);
  const explored = useMemo(
    () => exploreCoins(source.coins, { query, filters: parsed.filters, sort }),
    [source.coins, query, parsed.filters, sort],
  );

  const chips = useMemo(
    () => [
      ...BASE_CATEGORIES,
      ...(categories.resolved?.available ?? []).map(({ key, label }) => ({ key, label })),
    ],
    [categories.resolved],
  );

  const loadedCount = source.coins.length;
  const hasCriteria = query.trim() !== '' || activeCount > 0 || parsed.invalid.length > 0;

  let scopeText: string;
  if (favoritesOnly) {
    scopeText = `Избранное аккаунта · цены CoinGecko${favoriteCoins.unavailableCount > 0 ? ` · без данных: ${favoriteCoins.unavailableCount}` : ''}.`;
  } else if (selectedCategory === null) {
    scopeText = `Загружен только топ-${loadedCount} монет по капитализации, это не весь рынок.`;
  } else if (loadedCount < DEFAULT_PER_PAGE) {
    scopeText = `Категория «${selectedCategory.label}»: все монеты, которые вернул CoinGecko (${loadedCount}).`;
  } else {
    scopeText = `Категория «${selectedCategory.label}»: загружен топ-${loadedCount} по капитализации, в категории может быть больше монет.`;
  }

  const patchForm = (patch: Partial<FilterForm>): void => setForm((previous) => ({ ...previous, ...patch }));
  const resetFilters = (): void => setForm(EMPTY_FILTER_FORM);
  const resetAll = (): void => {
    setForm(EMPTY_FILTER_FORM);
    setQuery('');
  };

  const subtitle =
    source.updatedAt === null ? 'Данные: CoinGecko' : `Данные: CoinGecko · обновлено в ${formatTime(source.updatedAt)}`;

  let emptyNode: ReactNode;
  if (favoritesOnly && favorites.storageError === 'load' && favorites.favoriteIds.length === 0) {
    emptyNode = <EmptyState title="Избранное недоступно" message="Не удалось загрузить список аккаунта. Приложение повторит попытку при возвращении." />;
  } else if (favoritesOnly && favoriteCoins.status === 'empty') {
    emptyNode = <EmptyState title="В избранном пока пусто" message="Отметьте монету звездой в общем списке." actionLabel="Показать все монеты" onAction={() => { resetAll(); setCategoryKey(ALL_KEY); }} />;
  } else if (source.status === 'loading') {
    emptyNode = <LoadingState message={favoritesOnly ? 'Загружаем избранное…' : selectedCategory === null ? 'Загружаем рынок…' : 'Загружаем категорию…'} />;
  } else if (source.status === 'error') {
    emptyNode = <ErrorState {...describeMarketError(source.error?.kind ?? 'network')} onRetry={source.reload} />;
  } else if (loadedCount === 0) {
    emptyNode = <EmptyState title="В категории нет монет" message="CoinGecko не вернул монет для этой категории." />;
  } else {
    emptyNode = (
      <EmptyState
        title="Ничего не найдено"
        message={
          hasCriteria
            ? 'Среди загруженных монет нет подходящих. Смягчите условия поиска или фильтров.'
            : 'Нет монет для показа.'
        }
        actionLabel={hasCriteria ? 'Сбросить фильтры и поиск' : undefined}
        onAction={hasCriteria ? resetAll : undefined}
      />
    );
  }

  const movers = useMemo(() => {
    const withChange = source.coins.filter((c) => c.change24hPercent !== null && c.change24hPercent !== undefined);
    if (withChange.length === 0) return null;
    const sorted = [...withChange].sort((a, b) => (b.change24hPercent ?? 0) - (a.change24hPercent ?? 0));
    return { best: sorted[0]!, worst: sorted[sorted.length - 1]! };
  }, [source.coins]);

  if (!favoritesOnly && onOpenTrade !== undefined && source.status === 'error' && loadedCount === 0) {
    return (
      <Container>
        <FlatList
          data={[]}
          renderItem={() => null}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={[styles.header, readable]}
          ListHeaderComponent={
            <View style={[styles.header, styles.padded, styles.fallback]}>
              {embedded ? null : <ScreenHeader title="Рынок" />}
              <CategoryChips chips={BASE_CATEGORIES} selectedKey={ALL_KEY} onSelect={setCategoryKey} />
              <SearchInput value={query} onChangeText={setQuery} placeholder="Поиск торговой пары" />
              <TradingPairsFallback onTrade={onOpenTrade} onRetry={() => { source.reload(); categories.reload(); }} query={query} />
            </View>
          }
        />
      </Container>
    );
  }

  const header = (
    <View style={styles.header}>
      {source.status === 'ready' && !desktop ? (
        <View style={styles.padded}>
          <FeatureCard style={styles.hero}>
            <Text style={[typography.label, { color: colors.textSecondary }]}>Монет в списке</Text>
            <Text style={[styles.heroNumber, { color: colors.textPrimary }]} accessibilityLabel={`Монет в списке: ${loadedCount}`}>{String(explored.coins.length)}</Text>
            <Text style={[typography.caption, { color: colors.textSecondary }]}>{`из ${loadedCount} загруженных · CoinGecko`}</Text>
            {movers !== null ? (
              <View style={styles.heroPills}>
                <MetricPill label={`▲ ${movers.best.symbol} ${formatPercent(movers.best.change24hPercent ?? null, false)}`} />
                <MetricPill label={`▼ ${movers.worst.symbol} ${formatPercent(movers.worst.change24hPercent ?? null, false)}`} />
              </View>
            ) : null}
          </FeatureCard>
        </View>
      ) : null}
      <View style={styles.padded}>
        <SearchInput value={query} onChangeText={setQuery} />
      </View>

      <CategoryChips
        chips={chips}
        selectedKey={categoryKey}
        onSelect={setCategoryKey}
      />
      {categories.status === 'loading' ? (
        <Text style={[typography.caption, styles.note, { color: colors.textSecondary }]}>Загружаем категории…</Text>
      ) : null}
      {categories.status === 'error' ? (
        <View style={styles.note}>
          <Text style={[typography.caption, { color: colors.warning }]}>
            Не удалось загрузить список категорий. Пока доступны только все монеты.
          </Text>
          <Pressable accessibilityRole="button" accessibilityLabel="Повторить загрузку категорий" onPress={categories.reload}>
            <Text style={[typography.caption, styles.link, { color: colors.accent }]}>Повторить</Text>
          </Pressable>
        </View>
      ) : null}
      {categories.resolved !== null && categories.resolved.missing.length > 0 ? (
        <Text style={[typography.caption, styles.note, { color: colors.textSecondary }]}>
          {`Нет в списке CoinGecko, поэтому скрыто: ${categories.resolved.missing.map((item) => item.label).join(', ')}.`}
        </Text>
      ) : null}

      {/* Phase 11: market pulse and the analytics of the VeltriX pairs, on the full list without a search. */}
      {!favoritesOnly && selectedCategory === null && query.trim() === '' && market.coins.length > 0 ? <MarketPulse coins={market.coins} updatedAt={market.updatedAt} onCoinPress={(coin) => onCoinPress?.(coin)} /> : null}

      <View style={styles.sortRow}>
        <ExplorerSortBar value={sort} onChange={setSort} />
      </View>

      <View style={[styles.padded, styles.filterRow]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Фильтры"
          accessibilityState={{ selected: filtersOpen }}
          onPress={() => setFiltersOpen((open) => !open)}
          style={[
            styles.filterButton,
            { borderColor: activeCount > 0 ? colors.sheet : colors.hairlineStrong },
          ]}
        >
          <Text style={[typography.bodyStrong, { color: activeCount > 0 ? colors.sheet : colors.textPrimary }]}>
            {`Фильтры${activeCount > 0 ? ` · ${activeCount}` : ''} ${filtersOpen ? '▲' : '▼'}`}
          </Text>
        </Pressable>
        {activeCount > 0 ? (
          <Pressable accessibilityRole="button" accessibilityLabel="Сбросить фильтры" onPress={resetFilters}>
            <Text style={[typography.bodyStrong, styles.link, { color: colors.accent }]}>Сбросить</Text>
          </Pressable>
        ) : null}
      </View>

      {filtersOpen ? (
        <FilterPanel
          form={form}
          onChange={patchForm}
          onReset={resetFilters}
          invalid={parsed.invalid}
          warnings={warnings}
          activeCount={activeCount}
        />
      ) : null}

      {favorites.storageError === 'save' ? (
        <Text accessibilityRole="alert" style={[typography.caption, styles.note, { color: colors.warning }]}>
          Изменение избранного пока не сохранилось на сервере.
        </Text>
      ) : null}

      {source.status === 'ready' && source.error !== null ? (
        <View style={styles.banner}>
          <Text style={[typography.caption, { color: colors.warning }]}>
            Не удалось обновить данные. Показаны последние загруженные.
          </Text>
        </View>
      ) : null}

      {source.status === 'ready' ? (
        <View style={[styles.summary, desktop && styles.summaryWide]}>
          <Text style={[typography.bodyStrong, { color: colors.textPrimary }]}>
            {`Найдено: ${explored.coins.length} из ${loadedCount} загруженных`}
          </Text>
          {explored.excludedForMissingData > 0 ? (
            <Text style={[typography.caption, styles.summaryLine, { color: colors.textSecondary }]}>
              {`Без данных для выбранных условий: ${explored.excludedForMissingData} (не показаны, нулями не заменены).`}
            </Text>
          ) : null}
          <Text style={[typography.caption, styles.summaryLine, { color: colors.textSecondary }]}>{embedded && !favoritesOnly ? `${scopeText} ${subtitle}` : scopeText}</Text>
        </View>
      ) : null}
      {desktop && explored.coins.length > 0 ? (
        <View style={styles.tableTop}>
          <CoinTableHeader hasAction />
        </View>
      ) : null}
    </View>
  );

  return (
    <Container>
      {embedded ? null : <ScreenHeader title="Рынок" subtitle={subtitle} />}
      <FlatList
        data={explored.coins}
        keyExtractor={(coin) => coin.id}
        renderItem={({ item }) => {
          const action = <FavoriteButton coinName={item.name} active={favoriteIds.has(item.id)}
            disabled={!favorites.isLoaded || favorites.storageError === 'load'} onPress={() => favorites.toggleFavorite(item.id)} />;
          return desktop
            ? <View style={styles.tableRow}><CoinTableRow coin={item} onPress={onCoinPress} action={action} /></View>
            : <CoinCard coin={item} onPress={onCoinPress} action={action} />;
        }}
        ItemSeparatorComponent={desktop ? undefined : Separator}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={[styles.listContent, desktop ? styles.wide : readable]}
        refreshControl={
          <RefreshControl
            refreshing={source.isRefreshing}
            onRefresh={source.reload}
            tintColor={colors.accent}
            colors={[colors.accent]}
            progressBackgroundColor={colors.surfaceElevated}
          />
        }
        ListHeaderComponent={header}
        ListEmptyComponent={emptyNode}
      />
    </Container>
  );
}

function Separator() {
  return <View style={styles.separator} />;
}

const styles = StyleSheet.create({
  listContent: { paddingBottom: spacing.xxxl },
  header: { paddingBottom: spacing.md },
  fallback: { gap: spacing.md },
  padded: { paddingHorizontal: sizes.screenPadding },
  note: { marginHorizontal: sizes.screenPadding, marginTop: spacing.sm },
  link: { marginTop: spacing.xs },
  sortRow: { marginTop: spacing.md },
  filterRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: spacing.md },
  filterButton: {
    minHeight: 40,
    justifyContent: 'center',
    borderWidth: 1,
    borderRadius: radius.pill,
    paddingHorizontal: spacing.lg,
    backgroundColor: colors.surfaceElevated,
  },
  hero: { marginBottom: spacing.lg },
  heroNumber: { fontSize: 48, lineHeight: 54, fontWeight: '700', letterSpacing: -1.6 },
  heroPills: { flexDirection: 'row', gap: spacing.sm, flexWrap: 'wrap', marginTop: spacing.sm },
  banner: {
    marginHorizontal: sizes.screenPadding,
    marginTop: spacing.md,
    padding: spacing.md,
    borderRadius: radius.lg,
    backgroundColor: colors.warningMuted,
  },
  summary: { marginHorizontal: sizes.screenPadding, marginTop: spacing.md },
  summaryLine: { marginTop: spacing.xs },
  separator: { height: spacing.sm },
  wide: { width: '100%', maxWidth: 1320, alignSelf: 'center', paddingHorizontal: spacing.lg },
  summaryWide: { flexDirection: 'row', alignItems: 'baseline', gap: spacing.md, flexWrap: 'wrap' },
  tableTop: { marginTop: spacing.lg, marginHorizontal: sizes.screenPadding, backgroundColor: colors.surface, borderTopLeftRadius: radius.lg, borderTopRightRadius: radius.lg, borderWidth: 1, borderBottomWidth: 0, borderColor: colors.hairlineStrong, overflow: 'hidden' },
  tableRow: { marginHorizontal: sizes.screenPadding, backgroundColor: colors.surface, borderLeftWidth: 1, borderRightWidth: 1, borderColor: colors.hairlineStrong },
});
