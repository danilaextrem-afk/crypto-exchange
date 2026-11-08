import { useCallback, useEffect, useState } from 'react';
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';

import { CoinIcon, EmptyState, ErrorState, LoadingState, SearchInput } from '../components';
import { useFavoriteCoins } from '../hooks/useFavoriteCoins';
import { describeMarketError, fetchCoinsByIds, isMarketApiError } from '../services/marketApi';
import { colors, numeric, radius, spacing, typography } from '../theme';
import type { Coin } from '../types/market';
import { Card } from '../ui/kit';
import { formatTime } from '../utils/format';
import { buildComparison, MAX_COMPARE, orderCoins, toggleCompare } from './compareModel';
import { useCoinSearch } from './useCoinSearch';
import { readable } from '../ui/layout';

interface Loaded {
  readonly key: string;
  readonly coins: Coin[];
  readonly missing: string[];
  readonly at: number;
}

/**
 * Side-by-side comparison of up to three coins. Data: one CoinGecko request through the VeltriX
 * gateway; the source and the time are shown under the table, and the shared Screen strip says
 * when the numbers are a saved copy (the gateway marks them stale).
 */
export function CompareScreen({ initialIds, onOpenCoin, onAskAi }: { initialIds: string[]; onOpenCoin: (id: string) => void; onAskAi?: (coins: Coin[]) => void }) {
  const [ids, setIds] = useState<string[]>(initialIds);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const favorites = useFavoriteCoins();
  const [query, setQuery] = useState('');
  const search = useCoinSearch(query);
  const key = ids.join(',');

  const load = useCallback(
    (signal?: AbortSignal) => {
      if (ids.length === 0) return Promise.resolve();
      setError(null);
      return fetchCoinsByIds(ids, { includeChange7d: true, signal })
        .then((coins) => setLoaded({ key, ...orderCoins(ids, coins), at: Date.now() }))
        .catch((e: unknown) => {
          if (signal?.aborted) return;
          setError(isMarketApiError(e) ? describeMarketError(e.kind).message : 'Не удалось загрузить данные.');
        });
    },
    [ids, key],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const picker = (
    <View style={styles.chips} accessibilityLabel="Выбор монет для сравнения">
      {favorites.coins.map((coin) => {
        const on = ids.includes(coin.id);
        const blocked = !on && ids.length >= MAX_COMPARE;
        return (
          <Pressable
            key={coin.id}
            accessibilityRole="checkbox"
            accessibilityState={{ checked: on, disabled: blocked }}
            accessibilityLabel={`${coin.name}${blocked ? ', можно выбрать не больше трёх' : ''}`}
            disabled={blocked}
            onPress={() => setIds((current) => toggleCompare(current, coin.id))}
            hitSlop={{ top: 6, bottom: 6 }}
            style={({ pressed }) => [styles.chip, on && styles.chipOn, blocked && styles.chipBlocked, pressed && styles.chipPressed]}
          >
            <Text style={[typography.caption, styles.chipText, on && styles.chipTextOn]}>{on ? `✓ ${coin.symbol}` : coin.symbol}</Text>
          </Pressable>
        );
      })}
    </View>
  );

  const finder = (
    <View style={styles.finder}>
      <SearchInput value={query} onChangeText={setQuery} placeholder="Найти монету для сравнения" />
      {search.loading ? <Text style={[typography.caption, styles.muted]}>Ищем…</Text> : null}
      {search.error !== null ? <Text style={[typography.caption, styles.muted]}>{search.error}</Text> : null}
      {!search.loading && search.error === null && query.trim().length >= 2 && search.results.length === 0 ? (
        <Text style={[typography.caption, styles.muted]}>Ничего не найдено</Text>
      ) : null}
      {search.results.map((option) => {
        const on = ids.includes(option.id);
        const blocked = !on && ids.length >= MAX_COMPARE;
        return (
          <Pressable
            key={option.id}
            accessibilityRole="button"
            accessibilityLabel={on ? `${option.name}: уже в сравнении, убрать` : blocked ? `${option.name}: можно сравнить не больше трёх монет` : `Добавить ${option.name} в сравнение`}
            disabled={blocked}
            onPress={() => {
              setIds((current) => toggleCompare(current, option.id));
              setQuery('');
            }}
            style={({ pressed }) => [styles.result, blocked && styles.chipBlocked, pressed && styles.chipPressed]}
          >
            <CoinIcon imageUrl={option.image} symbol={option.symbol} size={28} />
            <View style={styles.flex}>
              <Text style={[typography.body, styles.text]} numberOfLines={1}>
                {option.name}
              </Text>
              <Text style={[typography.caption, styles.muted]}>
                {option.symbol}
                {option.marketCapRank !== null ? ` · #${option.marketCapRank}` : ''}
              </Text>
            </View>
            <Text style={[typography.caption, on ? styles.chipTextOn : styles.muted]}>{on ? 'В сравнении' : blocked ? 'Не больше 3' : 'Добавить'}</Text>
          </Pressable>
        );
      })}
    </View>
  );

  if (ids.length === 0) {
    return (
      <ScrollView contentContainerStyle={[styles.content, readable]}>
        <EmptyState title="Выберите монеты" message="Найдите монету поиском, отметьте до трёх из избранного или откройте сравнение со страницы монеты." />
        {finder}
        {favorites.coins.length > 0 ? picker : null}
      </ScrollView>
    );
  }
  const current = loaded?.key === key ? loaded : null;
  if (current === null && error === null) return <LoadingState message="Загружаем данные…" />;
  if (current === null) return <ErrorState message={error ?? undefined} onRetry={() => void load()} />;

  const rows = buildComparison(current.coins);
  const width = `${100 / Math.max(1, current.coins.length)}%` as const;

  return (
    <ScrollView
      contentContainerStyle={[styles.content, readable]}
      refreshControl={
        <RefreshControl
          tintColor={colors.accent}
          refreshing={refreshing}
          onRefresh={() => {
            setRefreshing(true);
            void load().finally(() => setRefreshing(false));
          }}
        />
      }
    >
      <Card>
        <View style={styles.headRow}>
          {current.coins.map((coin) => (
            <Pressable key={coin.id} accessibilityRole="link" accessibilityLabel={`Открыть ${coin.name}`} onPress={() => onOpenCoin(coin.id)} style={[styles.headCell, { width }]}>
              <CoinIcon imageUrl={coin.imageUrl} symbol={coin.symbol} size={32} />
              <Text style={[typography.bodyStrong, styles.text]} numberOfLines={1}>
                {coin.symbol}
              </Text>
              <Text style={[typography.caption, styles.muted]} numberOfLines={1}>
                {coin.name}
              </Text>
            </Pressable>
          ))}
        </View>
        {rows.map((row) => (
          <View key={row.key} style={styles.row} accessible accessibilityLabel={`${row.label}: ${row.cells.map((c, i) => `${current.coins[i]?.symbol ?? ''} ${c.text}`).join(', ')}`}>
            <Text style={[typography.label, styles.muted]}>{row.label}</Text>
            {row.hint !== undefined ? <Text style={[typography.caption, styles.faint]}>{row.hint}</Text> : null}
            <View style={styles.cells}>
              {row.cells.map((cell, i) => (
                <Text
                  key={`${row.key}-${current.coins[i]?.id ?? i}`}
                  style={[typography.bodyStrong, numeric, styles.cell, { width }, { color: cell.sign === 1 ? colors.positive : cell.sign === -1 ? colors.negative : colors.textPrimary }]}
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.8}
                >
                  {cell.text}
                </Text>
              ))}
            </View>
          </View>
        ))}
      </Card>

      {current.missing.length > 0 ? (
        <Text style={[typography.caption, styles.muted, styles.gap]}>Источник не вернул данные: {current.missing.join(', ')}.</Text>
      ) : null}
      <Text style={[typography.caption, styles.faint, styles.gap]}>
        Источник: CoinGecko через сервер VeltriX · получено в {formatTime(new Date(current.at))}. Изменения цены — по данным источника, не прогноз.
      </Text>

      {onAskAi !== undefined && current.coins.length >= 2 ? (
        <Pressable accessibilityRole="button" onPress={() => onAskAi(current.coins)} style={({ pressed }) => [styles.ask, pressed && styles.chipPressed]}>
          <Text style={[typography.bodyStrong, styles.askText]}>Спросить AI об этих монетах</Text>
        </Pressable>
      ) : null}

      <Text style={[typography.label, styles.muted, styles.gapLarge]}>Добавить монету · всего до {MAX_COMPARE}</Text>
      {finder}
      {favorites.coins.length > 0 ? (
        <>
          <Text style={[typography.label, styles.muted, styles.gapLarge]}>Из избранного</Text>
          {picker}
        </>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: spacing.lg, paddingBottom: spacing.xxxl },
  flex: { flex: 1 },
  finder: { gap: spacing.sm },
  result: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, minHeight: 52, paddingVertical: spacing.xs },
  text: { color: colors.textPrimary },
  muted: { color: colors.textSecondary },
  faint: { color: colors.textTertiary },
  gap: { marginTop: spacing.md },
  gapLarge: { marginTop: spacing.xl, marginBottom: spacing.sm },
  headRow: { flexDirection: 'row', paddingBottom: spacing.md, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  headCell: { alignItems: 'center', gap: 4, minHeight: 44 },
  row: { paddingVertical: spacing.md, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border, gap: 2 },
  cells: { flexDirection: 'row', marginTop: spacing.xs },
  cell: { textAlign: 'center' },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  chip: { minHeight: 36, paddingHorizontal: spacing.md, borderRadius: radius.pill, borderWidth: 1, borderColor: colors.borderStrong, justifyContent: 'center' },
  chipOn: { backgroundColor: colors.surfaceHigh, borderColor: colors.borderStrong },
  chipBlocked: { opacity: 0.4 },
  chipPressed: { opacity: 0.7 },
  chipText: { color: colors.textSecondary, fontWeight: '700' },
  chipTextOn: { color: colors.textPrimary },
  ask: { marginTop: spacing.lg, minHeight: 48, borderRadius: radius.pill, borderWidth: 1, borderColor: colors.accentBorder, alignItems: 'center', justifyContent: 'center' },
  askText: { color: colors.accent },
});
