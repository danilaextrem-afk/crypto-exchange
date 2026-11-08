import { useCallback, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { AssetFormModal } from './components/AssetFormModal';
import type { CoinSearchProvider } from './components/AssetFormModal';
import { AssetRow } from './components/AssetRow';
import { SummaryCard } from './components/SummaryCard';
import { portfolioTheme as t } from './theme';
import type { HoldingMetrics, PortfolioHolding } from './types';
import { usePortfolio } from './usePortfolio';
import { readable } from '../ui/layout';
import { showAlert } from '../ui/dialog';

export interface PortfolioScreenProps {
  /** Валюта CoinGecko (vs_currency). По умолчанию 'usd'. */
  vsCurrency?: string;
  /** Нажатие на актив: откройте здесь страницу монеты в вашей навигации. */
  onCoinPress?: (coinId: string) => void;
  /** Свой источник списка монет (например, уже загруженный рынок). */
  searchCoins?: CoinSearchProvider;
  /** Показывать заголовок внутри экрана. Отключите, если заголовок даёт навигация. */
  showTitle?: boolean;
}

export default function PortfolioScreen({
  vsCurrency = 'usd',
  onCoinPress,
  searchCoins,
  showTitle = true,
}: PortfolioScreenProps) {
  const portfolio = usePortfolio({ vsCurrency });
  const [formVisible, setFormVisible] = useState(false);
  const [editing, setEditing] = useState<PortfolioHolding | null>(null);

  const openAdd = useCallback(() => {
    setEditing(null);
    setFormVisible(true);
  }, []);

  const openEdit = useCallback((holding: PortfolioHolding) => {
    setEditing(holding);
    setFormVisible(true);
  }, []);

  const confirmDelete = useCallback(
    (holding: PortfolioHolding) => {
      showAlert(
        'Удалить актив?',
        `${holding.name} (${holding.symbol.toUpperCase()}) будет удалён из портфеля.`,
        [
          { text: 'Отмена', style: 'cancel' },
          {
            text: 'Удалить',
            style: 'destructive',
            onPress: () => {
              void portfolio.removeHolding(holding.id);
            },
          },
        ],
      );
    },
    [portfolio],
  );

  const hasHoldings = portfolio.metrics.length > 0;
  const refreshing = portfolio.priceStatus === 'loading' && hasHoldings;

  const renderItem = useCallback(
    ({ item }: { item: HoldingMetrics }) => (
      <AssetRow
        item={item}
        currency={portfolio.vsCurrency}
        onPress={onCoinPress ? () => onCoinPress(item.holding.coinId) : undefined}
        onEdit={() => openEdit(item.holding)}
        onDelete={() => confirmDelete(item.holding)}
      />
    ),
    [portfolio.vsCurrency, onCoinPress, openEdit, confirmDelete],
  );

  const header = (
    <View>
      {showTitle ? <Text style={styles.title}>Мой портфель</Text> : null}

      {portfolio.storageError ? (
        <View style={styles.banner}>
          <Text style={styles.bannerText}>{portfolio.storageError}</Text>
        </View>
      ) : null}

      {portfolio.priceError && hasHoldings ? (
        <View style={styles.banner}>
          <Text style={styles.bannerText}>{portfolio.priceError}</Text>
          <Pressable onPress={() => void portfolio.refreshPrices()} accessibilityRole="button" hitSlop={8}>
            <Text style={styles.bannerAction}>Повторить</Text>
          </Pressable>
        </View>
      ) : null}

      <SummaryCard
        summary={portfolio.summary}
        currency={portfolio.vsCurrency}
        priceStatus={portfolio.priceStatus}
        lastUpdated={portfolio.lastUpdated}
        hasHoldings={hasHoldings}
      />
    </View>
  );

  const empty = !portfolio.isLoaded ? (
    <View style={styles.center}>
      <ActivityIndicator color={t.colors.accent} />
    </View>
  ) : (
    <View style={styles.center}>
      <Text style={styles.emptyTitle}>Портфель пуст</Text>
      <Text style={styles.emptyText}>
        Добавьте монету, количество и цену покупки — стоимость и результат посчитаются автоматически.
      </Text>
      <Pressable style={styles.emptyButton} onPress={openAdd} accessibilityRole="button">
        <Text style={styles.emptyButtonText}>Добавить первый актив</Text>
      </Pressable>
    </View>
  );

  return (
    <View style={styles.container}>
      <FlatList
        data={portfolio.metrics}
        keyExtractor={(item) => item.holding.id}
        renderItem={renderItem}
        ListHeaderComponent={header}
        ListEmptyComponent={empty}
        contentContainerStyle={[styles.content, readable]}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void portfolio.refreshPrices()}
            tintColor={t.colors.accent}
            colors={[t.colors.accent]}
          />
        }
      />

      {hasHoldings ? (
        <Pressable style={styles.fab} onPress={openAdd} accessibilityRole="button" accessibilityLabel="Добавить актив">
          <Text style={styles.fabText}>+ Добавить</Text>
        </Pressable>
      ) : null}

      <AssetFormModal
        visible={formVisible}
        editing={editing}
        currency={portfolio.vsCurrency}
        existingCoinIds={portfolio.metrics.map((m) => m.holding.coinId)}
        onClose={() => setFormVisible(false)}
        onAdd={portfolio.addHolding}
        onUpdate={portfolio.updateHolding}
        searchProvider={searchCoins}
      />
    </View>
  );
}

export { PortfolioScreen };

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: t.colors.background },
  content: { padding: t.spacing.lg, paddingBottom: 96, flexGrow: 1 },
  title: { color: t.colors.text, fontSize: 26, fontWeight: '700', marginBottom: t.spacing.lg },
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: t.colors.surfaceRaised,
    borderRadius: t.radius.md,
    borderWidth: 1,
    borderColor: t.colors.warning,
    padding: t.spacing.md,
    marginBottom: t.spacing.md,
  },
  bannerText: { flex: 1, color: t.colors.text, fontSize: 13, marginRight: t.spacing.md },
  bannerAction: { color: t.colors.accent, fontSize: 14, fontWeight: '600' },
  center: { alignItems: 'center', paddingVertical: 40, paddingHorizontal: t.spacing.lg },
  emptyTitle: { color: t.colors.text, fontSize: 18, fontWeight: '600' },
  emptyText: { color: t.colors.textMuted, fontSize: 14, textAlign: 'center', marginTop: t.spacing.sm, lineHeight: 20 },
  emptyButton: {
    backgroundColor: t.colors.accent,
    borderRadius: t.radius.md,
    paddingVertical: 14,
    paddingHorizontal: t.spacing.xl,
    marginTop: t.spacing.xl,
  },
  emptyButtonText: { color: t.colors.onAccent, fontSize: 16, fontWeight: '700' },
  fab: {
    position: 'absolute',
    right: t.spacing.lg,
    bottom: t.spacing.xl,
    backgroundColor: t.colors.accent,
    borderRadius: 28,
    paddingVertical: 14,
    paddingHorizontal: t.spacing.xl,
    elevation: 4,
  },
  fabText: { color: t.colors.onAccent, fontSize: 16, fontWeight: '700' },
});
