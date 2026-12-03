import { useCallback, useEffect, useRef, useState } from 'react';
import { FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from 'react-native';

import { ApiError, describeError } from '../api/client';
import type { DemoLedgerEntry, DemoOrder, Page } from '../api/contracts';
import { api } from '../api/runtime';
import { Button, EmptyState, ErrorState, LoadingState } from '../components';
import { colors, numeric, spacing, typography } from '../theme';
import { Card, KeyValue, Pill, Segmented } from '../ui/kit';
import { formatAsset, formatDateTime, formatDecimal, formatSigned, formatUsdt, signOf } from './format';
import { OrderSummary } from './TradeScreen';
import { readable } from '../ui/layout';

type Tab = 'orders' | 'ledger';
type LoadMode = 'initial' | 'refresh' | 'more';

const KIND_LABEL: Record<DemoLedgerEntry['kind'], string> = {
  INITIAL_DEPOSIT: 'Начальный баланс',
  RESET: 'Сброс счёта',
  TRADE: 'Сделка',
  FEE: 'Комиссия',
  ORDER_LOCK: 'Резерв под заявку',
  ORDER_UNLOCK: 'Возврат резерва',
  FUTURES_MARGIN: 'Маржа фьючерса (демо)',
  FUTURES_PNL: 'Результат фьючерса (демо)',
};

function usePaged<T>(load: (before: string | null) => Promise<Page<T>>) {
  const [items, setItems] = useState<T[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'error' | 'more' | 'refreshing'>('loading');
  const [failure, setFailure] = useState<{ mode: LoadMode; error: ApiError | null } | null>(null);
  const busy = useRef(false);
  const fetchPage = useCallback(
    async (mode: LoadMode, before: string | null) => {
      if (busy.current) return;
      busy.current = true;
      setFailure(null);
      setState(mode === 'initial' ? 'loading' : mode === 'refresh' ? 'refreshing' : 'more');
      try {
        const page = await load(before);
        setItems((current) => (mode === 'more' ? [...current, ...page.items] : page.items));
        setCursor(page.nextCursor);
        setState('ready');
      } catch (e) {
        setFailure({ mode, error: e instanceof ApiError ? e : null });
        setState('error');
      } finally {
        busy.current = false;
      }
    },
    [load],
  );
  useEffect(() => {
    void fetchPage('initial', null);
  }, [fetchPage]);
  return { items, cursor, state, failure, refresh: () => fetchPage('refresh', null), more: () => (cursor === null ? undefined : fetchPage('more', cursor)) };
}

function OrderItem({ order }: { order: DemoOrder }) {
  const [open, setOpen] = useState(false);
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`Заявка ${order.symbol}`} accessibilityState={{ expanded: open }} onPress={() => setOpen((v) => !v)}>
      <OrderSummary order={order} />
      {open ? (
        <View style={styles.details}>
          <View style={styles.row}>
            <KeyValue label="Запрошено" value={formatAsset(order.requestedQuantity, order.baseAsset)} />
            <KeyValue label="Средняя цена" value={formatDecimal(order.averagePrice, 2, 2)} />
          </View>
          <View style={styles.row}>
            <KeyValue label="Сумма" value={formatUsdt(order.notional)} />
            <KeyValue label="Комиссия" value={formatUsdt(order.fee, 4)} tone="muted" />
          </View>
          <View style={styles.row}>
            <KeyValue label="Издержки спреда" value={formatUsdt(order.spreadCost, 4)} tone="muted" />
            <KeyValue label="Bybit в момент сделки" value={`${formatDecimal(order.executedQuote.rawBid, 2)} / ${formatDecimal(order.executedQuote.rawAsk, 2)}`} tone="muted" />
          </View>
          {order.fills.map((fill) => (
            <Text key={fill.tradeId} style={[typography.caption, numeric, styles.muted]}>
              {formatAsset(fill.quantity, order.baseAsset)} × {formatDecimal(fill.price, 4, 2)} (Bybit {formatDecimal(fill.marketPrice, 4, 2)})
            </Text>
          ))}
          {order.note !== null ? <Text style={[typography.caption, styles.muted]}>{order.note}</Text> : null}
          <Text style={[typography.caption, styles.faint]}>ID {order.orderId} · DEMO</Text>
        </View>
      ) : null}
    </Pressable>
  );
}

function LedgerItem({ entry }: { entry: DemoLedgerEntry }) {
  const sign = signOf(entry.amount);
  return (
    <View style={styles.ledgerRow}>
      <View style={styles.flex}>
        <Text style={[typography.bodyStrong, styles.text]}>{KIND_LABEL[entry.kind]}</Text>
        <Text style={[typography.caption, styles.muted]}>{formatDateTime(entry.createdAt)}</Text>
      </View>
      <View style={styles.right}>
        <Text style={[typography.bodyStrong, numeric, { color: sign > 0 ? colors.positive : sign < 0 ? colors.textPrimary : colors.textSecondary }]}>
          {formatSigned(entry.amount, 8)} {entry.asset}
        </Text>
        <Text style={[typography.caption, numeric, styles.muted]}>баланс {formatDecimal(entry.balanceAfter, 8)}</Text>
      </View>
    </View>
  );
}

/** Transaction history: demo orders (with fills) and every balance movement, paginated. */
export function HistoryScreen() {
  const [tab, setTab] = useState<Tab>('orders');
  const orders = usePaged(useCallback((before: string | null) => api.orders({ limit: 30, before }), []));
  const ledger = usePaged(useCallback((before: string | null) => api.ledger({ limit: 50, before }), []));
  const current = tab === 'orders' ? orders : ledger;

  const failedMore = current.failure?.mode === 'more';
  const failedRefresh = current.failure?.mode === 'refresh';
  const failureMessage = describeError(current.failure?.error ?? null);
  const footer =
    current.cursor !== null ? (
      <View style={styles.more}>
        {failedMore ? <Text style={[typography.caption, styles.muted]} accessibilityLiveRegion="polite">
          Не удалось загрузить продолжение. {failureMessage}
        </Text> : null}
        <Button label={failedMore ? 'Повторить загрузку продолжения' : 'Показать ещё'} variant="secondary" loading={current.state === 'more'} disabled={current.state === 'refreshing'} onPress={() => void current.more()} />
      </View>
    ) : current.items.length > 0 ? (
      <Text style={[typography.caption, styles.end]}>Это вся история · DEMO</Text>
    ) : null;

  return (
    <View style={styles.flex}>
      <View style={styles.tabs}>
        <Segmented options={[{ value: 'orders', label: 'Заявки' }, { value: 'ledger', label: 'Движения средств' }]} value={tab} onChange={(v) => setTab(v as Tab)} accessibilityLabel="Раздел истории" />
        <Pill label="DEMO" tone="accent" />
      </View>
      {current.state === 'loading' ? (
        <LoadingState message="Загружаем историю…" />
      ) : current.state === 'error' && current.items.length === 0 ? (
        <ErrorState message={failureMessage} onRetry={() => void current.refresh()} />
      ) : (
        <FlatList
          data={current.items as (DemoOrder | DemoLedgerEntry)[]}
          keyExtractor={(item) => ('orderId' in item && tab === 'orders' ? (item as DemoOrder).orderId : (item as DemoLedgerEntry).entryId)}
          contentContainerStyle={[styles.list, readable]}
          refreshControl={<RefreshControl tintColor={colors.accent} refreshing={current.state === 'refreshing'} onRefresh={() => void current.refresh()} />}
          ListHeaderComponent={failedRefresh ? (
            <Card style={styles.more}>
              <Text style={[typography.caption, styles.muted]} accessibilityLiveRegion="polite">
                Не удалось обновить историю. Показаны ранее загруженные данные. {failureMessage}
              </Text>
              <Button label="Повторить обновление истории" variant="secondary" onPress={() => void current.refresh()} />
            </Card>
          ) : null}
          ListEmptyComponent={<EmptyState title={tab === 'orders' ? 'Заявок пока нет' : 'Движений пока нет'} message="Совершите первую демо-сделку во вкладке «Торговля»." />}
          ListFooterComponent={footer}
          renderItem={({ item }) => <Card style={styles.card}>{tab === 'orders' ? <OrderItem order={item as DemoOrder} /> : <LedgerItem entry={item as DemoLedgerEntry} />}</Card>}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  tabs: { paddingHorizontal: spacing.lg, gap: spacing.sm, flexDirection: 'column', alignItems: 'stretch' },
  list: { padding: spacing.lg, gap: spacing.sm, paddingBottom: spacing.xxxl },
  card: { paddingVertical: spacing.sm },
  details: { gap: spacing.sm, paddingTop: spacing.sm },
  row: { flexDirection: 'row', gap: spacing.lg },
  text: { color: colors.textPrimary },
  muted: { color: colors.textSecondary },
  faint: { color: colors.textTertiary },
  ledgerRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, paddingVertical: spacing.xs },
  right: { alignItems: 'flex-end', gap: 2 },
  more: { marginTop: spacing.md, gap: spacing.sm },
  end: { color: colors.textTertiary, textAlign: 'center', marginTop: spacing.md },
});
