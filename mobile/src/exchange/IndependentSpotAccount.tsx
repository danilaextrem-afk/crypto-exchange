import { useFocusEffect } from 'expo-router';
import { useCallback, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import type { IndependentSpotBalance, IndependentSpotOrder, IndependentSpotOrderPage } from '../api/independentSpotAccount';
import { api } from '../api/runtime';
import { useAuth } from '../auth/AuthProvider';
import { Button, LoadingState } from '../components';
import { colors, spacing, typography } from '../theme';
import { Card, Pill, SectionLabel } from '../ui/kit';
import { formatTime } from '../utils/format';

const PAGE_SIZE = 5;

type Load<T> = { kind: 'loading' } | { kind: 'error' } | { kind: 'ready'; value: T };
type Orders = Load<IndependentSpotOrderPage> & { loadingMore?: boolean; pageError?: boolean };

const statusLabels = {
  OPEN: 'Открыта',
  PARTIALLY_FILLED: 'Частично исполнена',
  FILLED: 'Исполнена',
  CANCELLED: 'Отменена',
} as const;

export function IndependentSpotAccount() {
  const { state } = useAuth();
  if (state.status !== 'signedIn') return null;
  // Never reuse private UI state across accounts, even when both use the same cookie marker.
  return <AccountContent key={state.user.id} hideBalances={state.settings.hideBalances} />;
}

function AccountContent({ hideBalances }: { hideBalances: boolean }) {
  const [balances, setBalances] = useState<Load<IndependentSpotBalance[]>>({ kind: 'loading' });
  const [orders, setOrders] = useState<Orders>({ kind: 'loading' });
  const balanceRequest = useRef<AbortController | null>(null);
  const ordersRequest = useRef<AbortController | null>(null);

  const refreshBalances = useCallback(() => {
    balanceRequest.current?.abort();
    const controller = new AbortController();
    balanceRequest.current = controller;
    setBalances({ kind: 'loading' });
    void api.independentSpotBalances(controller.signal).then(
      (value) => { if (!controller.signal.aborted) setBalances({ kind: 'ready', value }); },
      () => { if (!controller.signal.aborted) setBalances({ kind: 'error' }); },
    );
  }, []);

  const loadOrders = useCallback((before: string | null) => {
    if (before !== null && ordersRequest.current) return;
    ordersRequest.current?.abort();
    const controller = new AbortController();
    ordersRequest.current = controller;
    if (before === null) setOrders({ kind: 'loading' });
    else setOrders((last) => ({ ...last, loadingMore: true, pageError: false }));
    void api.independentSpotOrders(PAGE_SIZE, before, controller.signal).then(
      (value) => {
        if (controller.signal.aborted) return;
        ordersRequest.current = null;
        setOrders((last) => before !== null && last.kind === 'ready'
          ? { kind: 'ready', value: { items: [...last.value.items, ...value.items], nextCursor: value.nextCursor } }
          : { kind: 'ready', value });
      },
      () => {
        if (controller.signal.aborted) return;
        ordersRequest.current = null;
        setOrders((last) => before !== null && last.kind === 'ready'
          ? { ...last, loadingMore: false, pageError: true }
          : { kind: 'error' });
      },
    );
  }, []);

  useFocusEffect(useCallback(() => {
    refreshBalances();
    loadOrders(null);
    return () => {
      balanceRequest.current?.abort();
      ordersRequest.current?.abort();
      balanceRequest.current = null;
      ordersRequest.current = null;
      setBalances({ kind: 'loading' });
      setOrders({ kind: 'loading' });
    };
  }, [loadOrders, refreshBalances]));

  return (
    <View testID="independent-spot-account" style={styles.stack}>
      <View testID="independent-spot-balances"><Card style={styles.stack}>
        <SectionLabel>Тестовые балансы</SectionLabel>
        {balances.kind === 'loading' ? <LoadingState message="Загружаем тестовые балансы…" rows={1} /> : null}
        {balances.kind === 'error' ? (
          <Text style={styles.muted} accessibilityLiveRegion="polite">Не удалось загрузить тестовые балансы.</Text>
        ) : null}
        {balances.kind === 'ready' && balances.value.length === 0 ? <Text style={styles.muted}>Нет тестовых балансов.</Text> : null}
        {balances.kind === 'ready' ? balances.value.map((row) => (
          <View style={styles.item} key={row.asset}>
            <Text style={styles.strong}>{row.asset}</Text>
            <View style={styles.columns}>
              <Amount label="Доступно" value={hideBalances ? '••••' : row.available} />
              <Amount label="В заявках" value={hideBalances ? '••••' : row.locked} />
            </View>
          </View>
        )) : null}
        <Button label="Обновить балансы" variant="secondary" onPress={refreshBalances} disabled={balances.kind === 'loading'} />
      </Card></View>
      <View testID="independent-spot-orders"><Card style={styles.stack}>
        <SectionLabel>Мои заявки</SectionLabel>
        <Text style={styles.muted}>История собственного тестового спота VeltriX.</Text>
        {orders.kind === 'loading' ? <LoadingState message="Загружаем ваши заявки…" rows={1} /> : null}
        {orders.kind === 'error' ? (
          <Text style={styles.muted} accessibilityLiveRegion="polite">Не удалось загрузить заявки VeltriX.</Text>
        ) : null}
        {orders.kind === 'ready' && orders.value.items.length === 0 ? (
          <Text style={styles.muted}>У вас пока нет спотовых заявок.</Text>
        ) : null}
        {orders.kind === 'ready' ? orders.value.items.map((row) => <OrderRow key={row.id} order={row} />) : null}
        {orders.pageError ? <Text style={styles.muted} accessibilityLiveRegion="polite">Не удалось загрузить следующую страницу.</Text> : null}
        {orders.kind === 'ready' && orders.value.nextCursor !== null ? (
          <Button label={orders.loadingMore ? 'Загружаем…' : 'Показать ещё'} variant="secondary"
            disabled={orders.loadingMore} onPress={() => loadOrders(orders.value.nextCursor)} />
        ) : null}
        <Button label="Обновить заявки" variant="secondary" onPress={() => loadOrders(null)} disabled={orders.kind === 'loading'} />
      </Card></View>
    </View>
  );
}

function Amount({ label, value }: { label: string; value: string }) {
  return <View style={styles.amount}>
    <Text style={styles.muted}>{label}</Text>
    <Text style={[styles.strong, styles.number]} selectable>{value}</Text>
  </View>;
}

function OrderRow({ order }: { order: IndependentSpotOrder }) {
  const date = new Date(order.createdAt);
  return (
    <View style={styles.item} testID={`independent-spot-order-${order.id}`}>
      <View style={styles.header}>
        <Text style={styles.strong}>{order.symbol} · {order.side === 'BUY' ? 'Покупка' : 'Продажа'}</Text>
        <Pill label={statusLabels[order.status]} tone={order.status === 'FILLED' ? 'positive' : 'neutral'} />
      </View>
      <View style={styles.columns}>
        <Amount label="Лимитная цена" value={order.limitPrice} />
        <Amount label="Объём" value={order.quantity} />
        <Amount label="Исполнено" value={order.filledQuantity} />
        <Amount label="Остаток" value={order.remainingQuantity} />
      </View>
      <Text style={styles.muted}>№ {order.id} · {order.timeInForce}{order.createdAt > 0
        ? ` · ${date.toLocaleDateString('ru-RU')} ${formatTime(date)}`
        : ' · Дата неизвестна'}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  stack: { gap: spacing.sm },
  item: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border, paddingTop: spacing.sm, gap: spacing.xs },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: spacing.xs },
  columns: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  amount: { flexBasis: '44%', flexGrow: 1, flexShrink: 1 },
  muted: { ...typography.caption, color: colors.textSecondary },
  strong: { ...typography.bodyStrong, color: colors.textPrimary },
  number: { fontVariant: ['tabular-nums'] },
});
