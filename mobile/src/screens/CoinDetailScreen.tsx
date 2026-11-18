import { ReactNode, useMemo, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import {
  ChangeBadge,
  CoinIcon,
  EmptyState,
  ErrorState,
  FavoriteButton,
  LoadingState,
  PeriodSelector,
  PriceChart,
  PriceText,
  Screen,
  ScreenHeader,
  StatRow,
} from '../components';
import { usePriceHistory, UsePriceHistoryResult } from '../hooks/usePriceHistory';
import { useFavorites } from '../providers/FavoritesProvider';
import { useMarketData } from '../providers/MarketsProvider';
import { describeMarketError } from '../services/marketApi';
import { colors, radius, sizes, spacing, typography } from '../theme';
import type { ChartPeriod, Coin } from '../types/market';
import { DEFAULT_CHART_PERIOD, getPriceRange, PERIOD_LABELS, periodChangePercent } from '../utils/chart';
import { formatChartDate, formatCompactUsd, formatPrice, NO_DATA_LABEL, withNoDataLabel } from '../utils/format';
import { readable } from '../ui/layout';
import { Card, LimeSheet, sheetInk } from '../ui/kit';
import { useLayout } from '../ui/layout';

interface CoinDetailScreenProps {
  /** Идентификатор монеты из адреса экрана. */
  coinId: string | undefined;
  onBack: () => void;
  /** VeltriX 1.0: extra actions under the price (e.g. "Trade" for coins with a DEMO pair, "Alert"). */
  /** The coin as loaded for this screen (shared Coin model: same id, prices and source as Markets). */
  renderActions?: (coin: Coin) => ReactNode;
}

interface ChartSectionProps {
  period: ChartPeriod;
  onChangePeriod: (period: ChartPeriod) => void;
  history: UsePriceHistoryResult;
}

/** Процент изменения цены; если данных нет, пишем об этом словами. */
function ChangeOrNoData({ percent }: { percent: number | null }) {
  if (percent === null) {
    return <Text style={[typography.bodyStrong, { color: colors.textSecondary }]}>{NO_DATA_LABEL}</Text>;
  }
  return <ChangeBadge percent={percent} />;
}

function ChartSection({ period, onChangePeriod, history }: ChartSectionProps) {
  const { status, points, error, reload } = history;
  const range = getPriceRange(points);
  const change = periodChangePercent(points);

  let body: ReactNode;
  if (status === 'loading') {
    body = <LoadingState message="Загружаем график…" />;
  } else if (status === 'error') {
    body = <ErrorState {...describeMarketError(error?.kind ?? 'network')} onRetry={reload} />;
  } else if (points.length < 2 || range === null) {
    body = (
      <EmptyState
        title="Нет данных для графика"
        message={`За период «${PERIOD_LABELS[period]}» источник не вернул достаточно цен. Выберите другой период или попробуйте позже.`}
      />
    );
  } else {
    body = (
      <View>
        <PriceChart points={points} period={period} />
        <View style={styles.axisRow}>
          <Text style={[typography.caption, { color: colors.textSecondary }]}>
            {formatChartDate(points[0].time, period)}
          </Text>
          <Text style={[typography.caption, { color: colors.textSecondary }]}>
            {formatChartDate(points[points.length - 1].time, period)}
          </Text>
        </View>
        <Text style={[typography.caption, styles.hint, { color: colors.textTertiary }]}>
          Коснитесь графика или проведите по нему пальцем, чтобы увидеть цену в выбранный момент.
        </Text>
        <View style={styles.changeRow}>
          <Text style={[typography.label, { color: colors.textSecondary }]}>
            ИЗМЕНЕНИЕ ЗА {PERIOD_LABELS[period].toUpperCase()}
          </Text>
          <ChangeOrNoData percent={change} />
        </View>
        <StatRow label="Цена в начале периода" value={withNoDataLabel(formatPrice(points[0].price))} divider />
        <StatRow
          label="Цена в конце периода"
          value={withNoDataLabel(formatPrice(points[points.length - 1].price))}
          divider
        />
        <StatRow label="Минимум за период" value={withNoDataLabel(formatPrice(range.min))} divider />
        <StatRow label="Максимум за период" value={withNoDataLabel(formatPrice(range.max))} divider />
      </View>
    );
  }

  return (
    <View style={styles.card}>
      <PeriodSelector value={period} onChange={onChangePeriod} />
      <View style={styles.chartBody}>{body}</View>
    </View>
  );
}

export default function CoinDetailScreen({ coinId, onBack, renderActions }: CoinDetailScreenProps) {
  const market = useMarketData();
  const { isFavorite, toggleFavorite, storageError } = useFavorites();
  const [period, setPeriod] = useState<ChartPeriod>(DEFAULT_CHART_PERIOD);
  const { desktop } = useLayout();
  const ink = sheetInk(desktop);

  // Данные монеты берём из уже загруженного списка рынка: повторного запроса не нужно.
  const coin = useMemo(() => market.coins.find((item) => item.id === coinId) ?? null, [market.coins, coinId]);
  const history = usePriceHistory(coin === null ? null : coin.id, period);

  if (market.status === 'loading') {
    return (
      <Screen>
        <ScreenHeader title="Монета" onBack={onBack} />
        <LoadingState message="Загружаем данные монеты…" />
      </Screen>
    );
  }
  if (market.status === 'error') {
    return (
      <Screen>
        <ScreenHeader title="Монета" onBack={onBack} />
        <ErrorState {...describeMarketError(market.error?.kind ?? 'network')} onRetry={market.reload} />
      </Screen>
    );
  }
  if (coin === null) {
    return (
      <Screen>
        <ScreenHeader title="Монета" onBack={onBack} />
        <EmptyState
          title="Монета не найдена"
          message="Её нет в загруженном списке. Вернитесь к рынку и выберите монету заново."
          actionLabel="К рынку"
          onAction={onBack}
        />
      </Screen>
    );
  }

  const subtitle = coin.rank === null ? coin.symbol : `${coin.symbol} · место #${coin.rank}`;

  return (
    <Screen>
      <ScreenHeader
        title={coin.name}
        subtitle={subtitle}
        onBack={onBack}
        right={<FavoriteButton active={isFavorite(coin.id)} onPress={() => toggleFavorite(coin.id)} />}
      />
      {storageError === 'save' ? (
        <View style={styles.warning}>
          <Text style={[typography.caption, { color: colors.warning }]}>
            Не удалось сохранить избранное на сервере. Проверьте связь: изменение отправится со следующей отметкой.
          </Text>
        </View>
      ) : null}
      <ScrollView contentContainerStyle={[styles.content, readable]}>
        <View style={styles.heroWrap}>
          <LimeSheet dark={desktop}>
            <View style={styles.heroTop}>
              <CoinIcon imageUrl={coin.imageUrl} symbol={coin.symbol} size={44} />
              <Text style={[typography.label, { color: ink.muted }]}>{coin.symbol} · цена, USD</Text>
            </View>
            <PriceText value={coin.priceUsd} variant="display" color={ink.ink} style={styles.heroPrice} />
            <View style={styles.heroRow}>
              {coin.change24hPercent === null ? (
                <Text style={[typography.bodyStrong, { color: ink.muted }]}>{NO_DATA_LABEL}</Text>
              ) : (
                <ChangeBadge percent={coin.change24hPercent} onSheet={!desktop} />
              )}
              <Text style={[typography.caption, styles.heroCaption, { color: ink.muted }]}>за 24 часа</Text>
            </View>
          </LimeSheet>
        </View>

        {renderActions ? renderActions(coin) : null}

        <ChartSection period={period} onChangePeriod={setPeriod} history={history} />

        <View style={styles.card}>
          <StatRow label="Рыночная капитализация" value={withNoDataLabel(formatCompactUsd(coin.marketCapUsd))} />
          <StatRow label="Объём торгов за 24 ч" value={withNoDataLabel(formatCompactUsd(coin.volume24hUsd))} divider />
          <StatRow label="Максимум за 24 ч" value={withNoDataLabel(formatPrice(coin.high24hUsd))} divider />
          <StatRow label="Минимум за 24 ч" value={withNoDataLabel(formatPrice(coin.low24hUsd))} divider />
          <StatRow label="Место по капитализации" value={coin.rank === null ? NO_DATA_LABEL : `#${coin.rank}`} divider />
        </View>

        <Text style={[typography.caption, styles.footnote, { color: colors.textSecondary }]}>
          Рыночные данные: CoinGecko. Сделки в VeltriX — только DEMO, с виртуальными средствами: реальная покупка, продажа и кошелёк не поддерживаются.
        </Text>
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: { paddingBottom: spacing.xxxl },
  heroWrap: { paddingHorizontal: sizes.screenPadding, paddingTop: spacing.sm },
  heroTop: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  heroPrice: { marginTop: spacing.sm, fontSize: 44, lineHeight: 50, fontWeight: '700', letterSpacing: -1.4 },
  heroRow: { flexDirection: 'row', alignItems: 'center', marginTop: spacing.sm },
  heroCaption: { marginLeft: spacing.sm },
  card: {
    backgroundColor: colors.surface,
    borderColor: colors.hairline,
    borderWidth: 1,
    borderRadius: radius.xl,
    padding: spacing.lg,
    marginHorizontal: sizes.screenPadding,
    marginTop: spacing.lg,
  },
  chartBody: { marginTop: spacing.md, minHeight: 200 },
  axisRow: { flexDirection: 'row', justifyContent: 'space-between', marginTop: spacing.xs },
  hint: { marginTop: spacing.xs },
  changeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: spacing.md,
    marginBottom: spacing.xs,
  },
  warning: {
    backgroundColor: colors.warningMuted,
    borderRadius: radius.lg,
    padding: spacing.md,
    marginHorizontal: sizes.screenPadding,
  },
  footnote: { paddingHorizontal: sizes.screenPadding, marginTop: spacing.xl },
});
