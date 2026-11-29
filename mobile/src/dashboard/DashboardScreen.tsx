import AsyncStorage from '@react-native-async-storage/async-storage';
import { useEffect, useState } from 'react';
import { Chip } from '../ui/kit';
import { ActivityIndicator, Platform, Pressable, RefreshControl, ScrollView, StatusBar, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { cloneElement, isValidElement, ReactNode, useMemo } from 'react';

import { CoinSection } from './components/CoinSection';
import { QuickAction, QuickActions } from './components/QuickActions';
import { StatCard } from './components/StatCard';
import { StatusBanner } from './components/StatusBanner';
import { createCoinGeckoDataSource } from './coingeckoDataSource';
import { describeError } from './errors';
import { NO_DATA, formatCompactUsd, formatPlainPercent, formatTime } from './format';
import { selectGainers, selectLosers, selectPopular } from './selectors';
import { dashboardColors, dashboardRadius, dashboardSpacing } from './theme';
import type { DashboardDataSource } from './types';
import { useDashboardData } from './useDashboardData';
import { readable, useLayout } from '../ui/layout';
import { TradingPairsFallback } from '../components/TradingPairsFallback';

export interface DashboardScreenProps {
  /** Свой источник данных (обёртка над существующим API-клиентом). По умолчанию — публичный CoinGecko API. */
  dataSource?: DashboardDataSource;
  /**
   * id избранных монет (CoinGecko id, например 'bitcoin'). Не передан — блок избранного не показывается.
   * Пустой массив — показывается подсказка «пока нет избранных».
   */
  favoriteIds?: readonly string[];
  /** Открыть экран монеты. */
  onOpenCoin?: (coinId: string) => void;
  onOpenMarket?: () => void;
  onOpenFavorites?: () => void;
  onOpenPortfolio?: () => void;
  onOpenConverter?: () => void;
  onOpenAlerts?: () => void;
  onOpenTrade?: (symbol: string) => void;
  onOpenCompare?: () => void;
  /** Rendered between the title and the market overview (VeltriX 1.0: demo account summary). */
  header?: ReactNode;
  /** Rendered on the right of the title row (VeltriX 1.0: notifications bell). */
  titleRight?: ReactNode;
  /** Phone (design v3): a full-width lime hero instead of the title row and the header; the lists follow on a black sheet. */
  phoneHero?: ReactNode;
  /** Сколько популярных монет показать (по умолчанию 8). */
  popularCount?: number;
  /** Сколько лидеров роста и падения показать (по умолчанию 5). */
  moversCount?: number;
  /** Верхний отступ под статус-бар. По умолчанию на Android берётся высота StatusBar, на iOS 0 (используйте свой SafeArea). */
  topInset?: number;
}

const MAX_CONTENT_WIDTH = 760;
const DESKTOP_MAX_WIDTH = 1320;
const H_PADDING = dashboardSpacing.lg;

let defaultSource: DashboardDataSource | null = null;
function getDefaultSource(): DashboardDataSource {
  if (defaultSource === null) defaultSource = createCoinGeckoDataSource();
  return defaultSource;
}

/** Главный экран VeltriX: обзор рынка, популярные монеты, лидеры роста и падения, избранное, быстрые переходы. */
export default function DashboardScreen({
  dataSource,
  favoriteIds,
  onOpenCoin,
  onOpenMarket,
  onOpenFavorites,
  onOpenConverter,
  onOpenAlerts,
  onOpenTrade,
  popularCount = 8,
  moversCount = 5,
  topInset,
  onOpenCompare,
  header,
  titleRight,
  phoneHero,
}: DashboardScreenProps) {
  const source = dataSource ?? getDefaultSource();
  const data = useDashboardData(source, favoriteIds);
  const { width } = useWindowDimensions();
  const { desktop } = useLayout();
  const sheet = phoneHero !== undefined && !desktop;
  const [showMovers, setShowMovers] = useState(true);
  const [preferencesLoaded, setPreferencesLoaded] = useState(false);
  useEffect(() => {
    let active = true;
    void AsyncStorage.getItem('veltrix.dashboard.movers').then((value) => {
      if (active) setShowMovers(value !== 'hidden');
    }).catch(() => undefined).finally(() => {
      if (active) setPreferencesLoaded(true);
    });
    return () => { active = false; };
  }, []);
  const toggleMovers = async () => {
    const next = !showMovers;
    await AsyncStorage.setItem('veltrix.dashboard.movers', next ? 'visible' : 'hidden').catch(() => undefined);
    setShowMovers(next);
  };
  // Website on a computer: a two-column board up to 1320 px next to the 236 px sidebar (rail below 1200 px).
  const boardWidth = Math.min(width - (width < 1200 ? 76 : 236) - H_PADDING * 2, DESKTOP_MAX_WIDTH);
  const statsWidth = Math.floor((boardWidth - dashboardSpacing.lg) * 0.58);

  const contentWidth = desktop ? statsWidth : Math.min(width, MAX_CONTENT_WIDTH) - H_PADDING * 2;
  const wide = width >= 700;
  const statColumns = desktop ? 3 : contentWidth >= 330 ? 2 : 1;
  const statWidth = Math.floor((contentWidth - dashboardSpacing.sm * (statColumns - 1)) / statColumns);
  // Four tools in a 2 × 2 grid on phones, one row on wide screens. Trade and Markets are tabs already.
  const actionColumns = contentWidth >= 520 ? 4 : 2;
  const paddingTop = topInset ?? (Platform.OS === 'android' ? StatusBar.currentHeight ?? 0 : 0);

  const popular = useMemo(() => selectPopular(data.coins, popularCount), [data.coins, popularCount]);
  const gainers = useMemo(() => selectGainers(data.coins, moversCount), [data.coins, moversCount]);
  const losers = useMemo(() => selectLosers(data.coins, moversCount), [data.coins, moversCount]);

  const actions: QuickAction[] = [
    { key: 'favorites', label: 'Избранное', icon: 'star-border', onPress: onOpenFavorites },
    { key: 'compare', label: 'Сравнение', icon: 'compare-arrows', onPress: onOpenCompare },
    { key: 'converter', label: 'Конвертер', icon: 'sync', onPress: onOpenConverter },
    { key: 'alerts', label: 'Оповещения', icon: 'notifications-active', onPress: onOpenAlerts },
  ];

  // The round shortcuts live on the lime sheet of the header (design v3), when the header accepts them.
  const hero = !desktop && isValidElement<{ actions?: QuickAction[] }>(header) ? cloneElement(header, { actions }) : header;

  const staleNotes: string[] = [];
  if (data.globalStale && data.globalAt !== null) {
    staleNotes.push(`показатели рынка — от ${formatTime(data.globalAt)}`);
  }
  if (data.coinsStale && data.coinsAt !== null) {
    staleNotes.push(`цены монет — от ${formatTime(data.coinsAt)}`);
  }
  const partialErrorKind = data.status === 'ready' ? data.coinsError ?? data.globalError : null;
  const failedParts: string[] = [];
  if (data.status === 'ready') {
    if (data.globalError !== null) failedParts.push('показатели рынка');
    if (data.coinsError !== null) failedParts.push('список монет');
  }

  const coinsLoadedEmpty = data.coinsAt !== null && data.coins.length === 0;
  const partialFallback = data.coinsError !== null && data.coinsAt === null && onOpenTrade !== undefined
    ? <TradingPairsFallback onTrade={onOpenTrade} onRetry={data.refresh} />
    : null;
  const movers = (
    <View style={[styles.moversRow, wide && styles.moversRowWide]}>
      <View style={wide ? styles.moversColWide : undefined}>
        <CoinSection
          title="Лидеры роста"
          subtitle="Среди топ-100 по капитализации, 24 ч"
          coins={gainers}
          onOpenCoin={onOpenCoin}
          emptyText={data.coinsAt === null ? NO_DATA : 'Среди загруженных монет нет растущих.'}
        />
      </View>
      <View style={wide ? styles.moversColWide : styles.moversGap}>
        <CoinSection
          title="Лидеры падения"
          subtitle="Среди топ-100 по капитализации, 24 ч"
          coins={losers}
          onOpenCoin={onOpenCoin}
          emptyText={data.coinsAt === null ? NO_DATA : 'Среди загруженных монет нет падающих.'}
        />
      </View>
    </View>
  );

  const marketStatus = (
    <>
      {data.status === 'loading' ? (
        <View style={styles.centerBox}>
          <ActivityIndicator color={dashboardColors.accent} />
          <Text style={styles.centerText}>Загружаем данные рынка…</Text>
        </View>
      ) : null}

      {data.status === 'error' && onOpenTrade !== undefined ? (
        <TradingPairsFallback onTrade={onOpenTrade} onRetry={data.refresh} />
      ) : data.status === 'error' ? (
        <View style={styles.centerBox}>
          <Text style={styles.errorTitle}>Данные временно недоступны</Text>
          <Text style={styles.centerText}>{describeError(data.coinsError ?? data.globalError ?? 'unknown')}</Text>
          <Pressable accessibilityRole="button" onPress={data.refresh} style={styles.retry}>
            <Text style={styles.retryText}>Повторить</Text>
          </Pressable>
        </View>
      ) : null}
    </>
  );

  return (
    <ScrollView
      style={[styles.screen, sheet && styles.screenSheet]}
      contentContainerStyle={sheet ? styles.contentSheet : [styles.content, desktop ? undefined : readable, { paddingTop: paddingTop + dashboardSpacing.lg }]}
      refreshControl={
        <RefreshControl
          refreshing={data.refreshing && data.status !== 'loading'}
          onRefresh={data.refresh}
          tintColor={dashboardColors.accent}
          colors={[dashboardColors.accent]}
          progressBackgroundColor={dashboardColors.surface}
        />
      }
    >
      {sheet ? phoneHero : null}
      <View style={[styles.column, desktop && styles.columnDesk, sheet && styles.blackSheet]}>
        {sheet ? null : (
        <View style={styles.titleRow}>
          <View>
            <Text style={styles.brand}>
              Veltri<Text style={styles.brandAccent}>X</Text>
            </Text>
            <Text style={styles.tagline}>Рынок · DEMO-торговля</Text>
          </View>
          <View style={styles.updated}>
            <Text style={styles.updatedText}>
              {data.lastUpdatedAt === null ? 'Ещё не обновлялось' : `Обновлено ${formatTime(data.lastUpdatedAt)}`}
            </Text>
            <Text style={styles.sourceText}>Данные: CoinGecko</Text>
          </View>
          {titleRight ?? null}
        </View>
        )}
        {desktop || sheet ? null : hero ?? null}
        {desktop ? (
          <View style={styles.deskRow}>
            <View style={styles.deskHeader}>{hero ?? null}</View>
            <View style={{ width: statsWidth, gap: dashboardSpacing.sm }}>
              {data.status === 'ready' ? (
                <View style={styles.statsGrid}>
                  <StatCard
                    label="КАПИТАЛИЗАЦИЯ РЫНКА"
                    value={formatCompactUsd(data.global?.totalMarketCapUsd)}
                    changePercent={data.global === null ? undefined : data.global.marketCapChange24hPercent}
                    hint={data.global === null ? 'Нет данных' : undefined}
                    width={statWidth}
                  />
                  <StatCard
                    label="ОБЪЁМ ЗА 24 Ч"
                    value={formatCompactUsd(data.global?.totalVolume24hUsd)}
                    hint={data.global === null ? 'Нет данных' : 'Все торговые пары'}
                    width={statWidth}
                  />
                  <StatCard
                    label="ДОМИНИРОВАНИЕ BTC"
                    value={formatPlainPercent(data.global?.btcDominancePercent)}
                    hint={data.global === null ? 'Нет данных' : 'Доля в общей капитализации'}
                    // Third tile of a two-column grid takes the whole row instead of leaving a hole.
                    width={statColumns === 2 ? contentWidth : statWidth}
                  />
                </View>
              ) : marketStatus}
              <QuickActions actions={actions} columns={4} containerWidth={statsWidth} />
            </View>
          </View>
        ) : marketStatus}


        {data.status === 'ready' ? (
          <View style={styles.sections}>
            {failedParts.length > 0 && partialErrorKind !== null ? (
              <StatusBanner
                message={`Не удалось обновить: ${failedParts.join(', ')}. ${describeError(partialErrorKind)}${
                  staleNotes.length > 0 ? ` Пока показаны более старые данные (${staleNotes.join('; ')}).` : ''
                }`}
                actionLabel="Повторить"
                onAction={data.refresh}
              />
            ) : null}

            {preferencesLoaded ? (
              <View style={{ alignSelf: 'flex-start' }}>
                <Chip label="Лидеры роста и падения" selected={showMovers} onPress={() => void toggleMovers()} />
              </View>
            ) : null}
            {partialFallback}
            {desktop ? (
              <>
                <View style={styles.deskRow}>
                  <View style={styles.deskMain}>
            <CoinSection
              title="Популярные монеты"
              subtitle="Крупнейшие по рыночной капитализации"
              coins={popular}
              onOpenCoin={onOpenCoin}
              actionLabel={onOpenMarket ? 'Весь рынок' : undefined}
              onAction={onOpenMarket}
              emptyText={coinsLoadedEmpty ? 'Сервис не вернул список монет.' : 'Нет данных. Потяните вниз, чтобы обновить.'}
            />

            {favoriteIds !== undefined ? (
              <CoinSection
                title="Избранное"
                coins={data.favorites}
                onOpenCoin={onOpenCoin}
                actionLabel={onOpenFavorites ? 'Все' : undefined}
                onAction={onOpenFavorites}
                emptyText={
                  favoriteIds.length === 0
                    ? 'Пока нет избранных монет. Добавьте их на экране монеты.'
                    : data.favoritesLoading
                      ? 'Загружаем избранное…'
                      : 'Нет данных по избранным монетам.'
                }
                footer={
                  data.favoritesMissingIds.length > 0 && favoriteIds.length > 0 ? (
                    <Text style={styles.footnote}>
                      {data.favoritesError !== null
                        ? `Не удалось загрузить: ${data.favoritesMissingIds.length}. ${describeError(data.favoritesError)}`
                        : `Нет данных для монет: ${data.favoritesMissingIds.length}.`}
                    </Text>
                  ) : null
                }
              />
            ) : null}

                  </View>
                  {preferencesLoaded && showMovers ? <View style={styles.deskSide}>
                    <CoinSection title="Лидеры роста" subtitle="Среди топ-100 по капитализации, 24 ч" coins={gainers} onOpenCoin={onOpenCoin} emptyText={data.coinsAt === null ? NO_DATA : 'Среди загруженных монет нет растущих.'} />
                    <CoinSection title="Лидеры падения" subtitle="Среди топ-100 по капитализации, 24 ч" coins={losers} onOpenCoin={onOpenCoin} emptyText={data.coinsAt === null ? NO_DATA : 'Среди загруженных монет нет падающих.'} />
                  </View> : null}
                </View>
              </>
            ) : sheet ? (
              <>
                <CoinSection
                  title="Популярные монеты"
                  subtitle="Крупнейшие по рыночной капитализации"
                  coins={popular}
                  onOpenCoin={onOpenCoin}
                  actionLabel={onOpenMarket ? 'Весь рынок' : undefined}
                  onAction={onOpenMarket}
                  emptyText={coinsLoadedEmpty ? 'Сервис не вернул список монет.' : 'Нет данных. Потяните вниз, чтобы обновить.'}
                  flat
                />
                {favoriteIds !== undefined ? (
                  <CoinSection
                    title="Избранное"
                    coins={data.favorites}
                    onOpenCoin={onOpenCoin}
                    actionLabel={onOpenFavorites ? 'Все' : undefined}
                    onAction={onOpenFavorites}
                    emptyText={favoriteIds.length === 0 ? 'Пока нет избранных монет. Добавьте их на экране монеты.' : data.favoritesLoading ? 'Загружаем избранное…' : 'Нет данных по избранным монетам.'}
                    flat
                  />
                ) : null}
                {preferencesLoaded && showMovers ? <>
                <CoinSection title="Лидеры роста" subtitle="Среди топ-100 по капитализации, 24 ч" coins={gainers} onOpenCoin={onOpenCoin} emptyText={data.coinsAt === null ? NO_DATA : 'Среди загруженных монет нет растущих.'} flat />
                <CoinSection title="Лидеры падения" subtitle="Среди топ-100 по капитализации, 24 ч" coins={losers} onOpenCoin={onOpenCoin} emptyText={data.coinsAt === null ? NO_DATA : 'Среди загруженных монет нет падающих.'} flat />
                </> : null}
                <View style={styles.statsGrid}>
                  <StatCard label="КАПИТАЛИЗАЦИЯ РЫНКА" value={formatCompactUsd(data.global?.totalMarketCapUsd)} changePercent={data.global === null ? undefined : data.global.marketCapChange24hPercent} hint={data.global === null ? 'Нет данных' : undefined} width={statWidth} />
                  <StatCard label="ОБЪЁМ ЗА 24 Ч" value={formatCompactUsd(data.global?.totalVolume24hUsd)} hint={data.global === null ? 'Нет данных' : 'Все торговые пары'} width={statWidth} />
                  <StatCard label="ДОМИНИРОВАНИЕ BTC" value={formatPlainPercent(data.global?.btcDominancePercent)} hint={data.global === null ? 'Нет данных' : 'Доля в общей капитализации'} width={statColumns === 2 ? contentWidth : statWidth} />
                </View>
                <Text style={styles.updatedText}>
                  {data.lastUpdatedAt === null ? 'Ещё не обновлялось' : `Обновлено ${formatTime(data.lastUpdatedAt)}`} · данные CoinGecko
                </Text>
              </>
            ) : (
              <>
            <View style={styles.statsGrid}>
              <StatCard
                label="КАПИТАЛИЗАЦИЯ РЫНКА"
                value={formatCompactUsd(data.global?.totalMarketCapUsd)}
                changePercent={data.global === null ? undefined : data.global.marketCapChange24hPercent}
                hint={data.global === null ? 'Нет данных' : undefined}
                width={statWidth}
              />
              <StatCard
                label="ОБЪЁМ ЗА 24 Ч"
                value={formatCompactUsd(data.global?.totalVolume24hUsd)}
                hint={data.global === null ? 'Нет данных' : 'Все торговые пары'}
                width={statWidth}
              />
              <StatCard
                label="ДОМИНИРОВАНИЕ BTC"
                value={formatPlainPercent(data.global?.btcDominancePercent)}
                hint={data.global === null ? 'Нет данных' : 'Доля в общей капитализации'}
                // Third tile of a two-column grid takes the whole row instead of leaving a hole.
                width={statColumns === 2 ? contentWidth : statWidth}
              />
            </View>

            {hero === header ? <QuickActions actions={actions} columns={actionColumns} containerWidth={contentWidth} /> : null}

            {favoriteIds !== undefined ? (
              <CoinSection
                title="Избранное"
                coins={data.favorites}
                onOpenCoin={onOpenCoin}
                actionLabel={onOpenFavorites ? 'Все' : undefined}
                onAction={onOpenFavorites}
                emptyText={
                  favoriteIds.length === 0
                    ? 'Пока нет избранных монет. Добавьте их на экране монеты.'
                    : data.favoritesLoading
                      ? 'Загружаем избранное…'
                      : 'Нет данных по избранным монетам.'
                }
                footer={
                  data.favoritesMissingIds.length > 0 && favoriteIds.length > 0 ? (
                    <Text style={styles.footnote}>
                      {data.favoritesError !== null
                        ? `Не удалось загрузить: ${data.favoritesMissingIds.length}. ${describeError(data.favoritesError)}`
                        : `Нет данных для монет: ${data.favoritesMissingIds.length}.`}
                    </Text>
                  ) : null
                }
              />
            ) : null}

            <CoinSection
              title="Популярные монеты"
              subtitle="Крупнейшие по рыночной капитализации"
              coins={popular}
              onOpenCoin={onOpenCoin}
              actionLabel={onOpenMarket ? 'Весь рынок' : undefined}
              onAction={onOpenMarket}
              emptyText={coinsLoadedEmpty ? 'Сервис не вернул список монет.' : 'Нет данных. Потяните вниз, чтобы обновить.'}
            />

            {preferencesLoaded && showMovers ? movers : null}

              </>
            )}
            <Text style={styles.disclaimer}>
              Цены и показатели предоставлены CoinGecko и могут отставать от биржевых. Это не инвестиционная рекомендация.
            </Text>
          </View>
        ) : null}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: dashboardColors.background },
  screenSheet: { backgroundColor: '#000000' },
  contentSheet: { paddingBottom: dashboardSpacing.xxl, backgroundColor: '#000000' },
  blackSheet: { maxWidth: undefined, marginTop: -14, backgroundColor: '#000000', borderTopLeftRadius: 24, borderTopRightRadius: 24, paddingHorizontal: H_PADDING, paddingTop: dashboardSpacing.lg },
  content: { paddingHorizontal: H_PADDING, paddingBottom: dashboardSpacing.xxl, alignItems: 'center' },
  column: { width: '100%', maxWidth: MAX_CONTENT_WIDTH },
  columnDesk: { maxWidth: DESKTOP_MAX_WIDTH },
  deskRow: { flexDirection: 'row', gap: dashboardSpacing.lg, alignItems: 'flex-start' },
  deskHeader: { flex: 1, minWidth: 0 },
  deskMain: { flex: 1.35, minWidth: 0, gap: dashboardSpacing.lg },
  deskSide: { flex: 1, minWidth: 0, gap: dashboardSpacing.lg },
  titleRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-end', marginBottom: dashboardSpacing.lg },
  brand: { color: dashboardColors.textPrimary, fontSize: 30, fontWeight: '900', letterSpacing: 0.5 },
  brandAccent: { color: dashboardColors.accent },
  tagline: { color: dashboardColors.textSecondary, fontSize: 13, marginTop: 2 },
  updated: { alignItems: 'flex-end' },
  updatedText: { color: dashboardColors.textSecondary, fontSize: 12 },
  sourceText: { color: dashboardColors.textDisabled, fontSize: 11, marginTop: 2 },
  sections: { gap: dashboardSpacing.lg },
  statsGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: dashboardSpacing.sm },
  moversRow: { gap: dashboardSpacing.lg },
  moversRowWide: { flexDirection: 'row' },
  moversColWide: { flex: 1, marginRight: dashboardSpacing.sm },
  moversGap: {},
  footnote: { color: dashboardColors.textSecondary, fontSize: 12, paddingBottom: dashboardSpacing.md },
  disclaimer: { color: dashboardColors.textDisabled, fontSize: 11, textAlign: 'center', lineHeight: 16 },
  centerBox: {
    backgroundColor: dashboardColors.surface,
    borderColor: dashboardColors.border,
    borderWidth: 1,
    borderRadius: dashboardRadius.lg,
    padding: dashboardSpacing.xl,
    alignItems: 'center',
    gap: dashboardSpacing.sm,
  },
  centerText: { color: dashboardColors.textSecondary, fontSize: 14, textAlign: 'center' },
  errorTitle: { color: dashboardColors.textPrimary, fontSize: 17, fontWeight: '800' },
  retry: {
    marginTop: dashboardSpacing.sm,
    backgroundColor: dashboardColors.surfaceElevated,
    borderRadius: dashboardRadius.pill,
    paddingHorizontal: dashboardSpacing.xl,
    paddingVertical: dashboardSpacing.md,
  },
  retryText: { color: dashboardColors.textPrimary, fontWeight: '800' },
});
