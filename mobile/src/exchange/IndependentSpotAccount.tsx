import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { useFocusEffect } from 'expo-router';
import { useEffect, useCallback, useRef, useState } from 'react';
import { AppState, Pressable, StyleSheet, Text, View } from 'react-native';

import type { IndependentSpotOrder, IndependentSpotOrderPage } from '../api/independentSpotAccount';
import { newClientOrderId, ApiError } from '../api/client';
import { api } from '../api/runtime';
import { startSpotAccountRefresh } from '../api/spotAccountRefresh';
import { spotAssetAllocation } from '../api/spotPortfolio';
import type { SpotValuationSnapshot } from '../api/spotPortfolioValuation';
import { IndependentSpotValuation } from './IndependentSpotValuation';
import { IndependentSpotExecutions } from './IndependentSpotExecutions';
import { useAuth } from '../auth/AuthProvider';
import { Button, LoadingState } from '../components';
import { colors, numeric, radius, sizes, spacing, typography } from '../theme';
import { Card, Pill } from '../ui/kit';
import { tapHaptic } from '../ui/motion';
import { formatTime } from '../utils/format';

const PAGE_SIZE = 5;

type Load<T> = { kind: 'loading' } | { kind: 'error' } | { kind: 'ready'; value: T };
type Orders = Load<IndependentSpotOrderPage> & { loadingMore?: boolean; pageError?: boolean };

const statusLabels = {
  OPEN: 'Открыта',
  PARTIALLY_FILLED: 'Частично',
  FILLED: 'Исполнена',
  CANCELLED: 'Отменена',
} as const;

export function IndependentSpotAccount({ refreshVersion }: { refreshVersion: number }) {
  const { state } = useAuth();
  if (state.status !== 'signedIn') return null;
  // Never reuse private UI state across accounts, even when both use the same cookie marker.
  return <AccountContent key={state.user.id} owner={state.user.id} hideBalances={state.settings.hideBalances} refreshVersion={refreshVersion} />;
}

function AccountContent({ hideBalances, owner, refreshVersion }: { hideBalances: boolean; owner: string; refreshVersion: number }) {
  const [notice, setNotice] = useState('');
  const [balances, setBalances] = useState<Load<SpotValuationSnapshot>>({ kind: 'loading' });
  const [expandedOrder, setExpandedOrder] = useState<string | null>(null);
  const [orders, setOrders] = useState<Orders>({ kind: 'loading' });
  const [refreshing, setRefreshing] = useState(false);
  const [historyPaused, setHistoryPaused] = useState(false);
  const refresh = useRef<ReturnType<typeof startSpotAccountRefresh> | null>(null);
  const snapshotBusy = useRef(false);
  const loadedLimit = useRef(PAGE_SIZE);
  const resetPending = useRef(false);
  const ordersRequest = useRef<AbortController | null>(null);

  const requestRefresh = useCallback(() => refresh.current?.request(), []);

  const loadOrders = useCallback((before: string | null) => {
    if (before === null) { requestRefresh(); return; }
    if (ordersRequest.current || snapshotBusy.current || !refresh.current) return;
    const controller = new AbortController();
    ordersRequest.current = controller;
    setOrders(last => ({ ...last, loadingMore: true, pageError: false }));
    void api.independentSpotOrders(PAGE_SIZE, before, controller.signal).then(
      value => {
        if (controller.signal.aborted) return;
        loadedLimit.current += value.items.length;
        setHistoryPaused(loadedLimit.current > 200);
        setOrders(last => last.kind === 'ready'
          ? { kind: 'ready', value: { items: [...last.value.items, ...value.items], nextCursor: value.nextCursor } }
          : { kind: 'ready', value });
      },
      () => {
        if (!controller.signal.aborted) setOrders(last => ({ ...last, loadingMore: false, pageError: true }));
      },
    ).finally(() => {
      if (ordersRequest.current === controller) ordersRequest.current = null;
    });
  }, [requestRefresh]);

  const refreshSnapshot = useCallback(async (signal: AbortSignal) => {
    // Pagination takes priority; a subsequent periodic or event-driven read will refresh it.
    if (ordersRequest.current || signal.aborted) return;
    snapshotBusy.current = true;
    setRefreshing(true);
    const reset = resetPending.current;
    const limit = reset ? PAGE_SIZE : loadedLimit.current > 200 ? PAGE_SIZE : loadedLimit.current;
    try {
      const view = await api.independentSpotAccountView(limit, signal);
      if (signal.aborted) return;
      setBalances({ kind: 'ready', value: { balances: view.balances, serverTime: view.serverTime, valuation: view.valuation } });
      if (reset || loadedLimit.current <= 200) {
        if (reset) {
          loadedLimit.current = PAGE_SIZE;
          resetPending.current = false;
          setHistoryPaused(false);
        }
        setOrders({ kind: 'ready', value: view.orders });
        setExpandedOrder(old => view.orders.items.some(row => row.id === old) ? old : null);
      }
    } catch {
      if (!signal.aborted) {
        setBalances({ kind: 'error' });
        setOrders({ kind: 'error' });
        // A failed read must not keep private rows visible; restart at the newest page.
        loadedLimit.current = PAGE_SIZE;
        setHistoryPaused(false);
      }
    } finally {
      // A suspended request must never mutate a newly focused lifecycle.
      if (!signal.aborted) {
        snapshotBusy.current = false;
        setRefreshing(false);
      }
    }
  }, []);

  useFocusEffect(useCallback(() => {
    const stop = () => {
      refresh.current?.stop();
      refresh.current = null;
      ordersRequest.current?.abort();
      ordersRequest.current = null;
      snapshotBusy.current = false;
      loadedLimit.current = PAGE_SIZE;
      resetPending.current = false;
      setRefreshing(false);
      setHistoryPaused(false);
      setExpandedOrder(null);
      setBalances({ kind: 'loading' });
      setOrders({ kind: 'loading' });
    };
    const start = () => {
      if (!refresh.current) refresh.current = startSpotAccountRefresh({ refresh: refreshSnapshot });
    };
    if (AppState.currentState === 'active' || AppState.currentState == null) start();
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active') start();
      else stop();
    });
    return () => { subscription.remove(); stop(); };
  }, [refreshSnapshot]));

  useEffect(() => { requestRefresh(); }, [refreshVersion, requestRefresh]);

  return (
    <View testID="independent-spot-account" style={styles.stack}>
      <View testID="independent-spot-balances"><Card style={styles.balanceCard}>
        <SectionHead title="Тестовые балансы" eyebrow="СЧЁТ · СПОТ"
          onRefresh={requestRefresh} refreshLabel="Обновить балансы" busy={balances.kind === 'loading'} />
        {balances.kind === 'loading' ? <LoadingState message="Загружаем тестовые балансы…" rows={1} /> : null}
        {balances.kind === 'error' ? (
          <Text style={styles.muted} accessibilityLiveRegion="polite">Не удалось загрузить тестовые балансы.</Text>
        ) : null}
        {balances.kind === 'ready' && !hideBalances && <IndependentSpotValuation snapshot={balances.value} />}
        {balances.kind === 'ready' && balances.value.balances.length === 0 ? <Text style={styles.muted}>Нет тестовых балансов.</Text> : null}
        {balances.kind === 'ready' && balances.value.balances.length > 0 ? (
          <View style={styles.assetGrid}>{balances.value.balances.map((row) => {
            const allocation = spotAssetAllocation(row);
            return (
            <View style={styles.assetTile} key={row.asset} testID={'spot-balance-' + row.asset}>
              <View style={styles.assetHead}>
                <View style={[styles.assetGlyph, row.asset === 'BTC' && styles.assetGlyphBtc]}>
                  <Text style={[styles.assetGlyphText, row.asset === 'BTC' && styles.assetGlyphTextBtc]}>
                    {row.asset === 'BTC' ? '₿' : row.asset === 'USDT' ? '₮' : row.asset.slice(0, 1)}
                  </Text>
                </View>
                <Text style={styles.assetName}>{row.asset}</Text>
              </View>
              <Text style={styles.metricLabel}>Всего · {row.asset}</Text>
              <Text style={styles.assetValue} selectable>{hideBalances ? '••••' : displayDecimal(allocation.total) + ' ' + row.asset}</Text>
              {!hideBalances && <View style={styles.allocationTrack} accessibilityLabel={`В заявках ${allocation.lockedPercent}% от баланса ${row.asset}`}>
                <View style={[styles.allocationFill, { width: `${allocation.lockedPercent}%` }]} />
              </View>}
              <Text style={styles.metricLabel}>Доступно</Text>
              <Text style={styles.assetValue} selectable>{hideBalances ? '••••' : displayDecimal(row.available)}</Text>
              <View style={styles.reserve}>
                <Text style={styles.metricLabel}>В заявках</Text>
                <Text style={styles.reserveValue} selectable>{hideBalances ? '••••' : displayDecimal(row.locked)}</Text>
              </View>
            </View>
          ); })}</View>
        ) : null}
      </Card></View>
      <View testID="independent-spot-orders"><Card style={styles.ordersCard}>
        <SectionHead title="Мои заявки" onRefresh={() => loadOrders(null)}
          refreshLabel="Обновить заявки" busy={orders.kind === 'loading'} />
        {notice ? <Text accessibilityLiveRegion="polite" style={styles.muted}>{notice}</Text> : null}
        {orders.kind === 'loading' ? <View style={styles.inset}><LoadingState message="Загружаем ваши заявки…" rows={1} /></View> : null}
        {orders.kind === 'error' ? (
          <Text style={[styles.inset, styles.muted]} accessibilityLiveRegion="polite">Не удалось загрузить заявки VeltriX.</Text>
        ) : null}
        {orders.kind === 'ready' && orders.value.items.length === 0 ? (
          <Text style={[styles.inset, styles.muted]}>У вас пока нет спотовых заявок.</Text>
        ) : null}
        {orders.kind === 'ready' ? orders.value.items.map((row) => (
          <OrderRow key={row.id} order={row} open={expandedOrder === row.id} owner={owner}
            onResult={(message) => { setNotice(message); requestRefresh(); }}
            onToggle={() => {
              tapHaptic();
              setExpandedOrder((last) => last === row.id ? null : row.id);
            }} />
        )) : null}
        {historyPaused ? <View style={styles.inset}>
          <Text style={styles.muted}>Автообновление истории приостановлено для длинного списка. Балансы обновляются.</Text>
          <Button label="Вернуться к последним заявкам" variant="secondary" disabled={refreshing || orders.loadingMore}
            onPress={() => { resetPending.current = true; requestRefresh(); }} />
        </View> : null}
        {orders.pageError ? <Text style={[styles.inset, styles.muted]} accessibilityLiveRegion="polite">Не удалось загрузить следующую страницу.</Text> : null}
        {orders.kind === 'ready' && orders.value.nextCursor !== null ? (
          <View style={styles.footer}><Button label={orders.loadingMore ? 'Загружаем…' : 'Показать ещё'} variant="secondary"
            disabled={orders.loadingMore || refreshing} onPress={() => loadOrders(orders.value.nextCursor)} /></View>
        ) : null}
      </Card></View>
      <IndependentSpotExecutions refreshVersion={refreshVersion} hideBalances={hideBalances} />
    </View>
  );
}

function SectionHead({ title, eyebrow, onRefresh, refreshLabel, busy }: {
  title: string; eyebrow?: string; onRefresh: () => void; refreshLabel: string; busy: boolean;
}) {
  return (
    <View style={[styles.sectionHead, !eyebrow && styles.ordersHead]}>
      <View style={styles.flex}>
        {eyebrow ? <Text style={styles.eyebrow}>{eyebrow}</Text> : null}
        <Text accessibilityRole="header" style={styles.sectionTitle}>{title}</Text>
      </View>
      <Pressable accessibilityRole="button" accessibilityLabel={refreshLabel} accessibilityState={{ disabled: busy, busy }}
        disabled={busy} onPress={() => { tapHaptic(); onRefresh(); }}
        style={({ pressed }) => [styles.refresh, pressed && styles.refreshPressed, busy && styles.dim]}>
        <MaterialIcons name="refresh" size={20} color={colors.accent} />
      </Pressable>
    </View>
  );
}

function OrderRow({ order, open, onToggle, owner, onResult }: {
  order: IndependentSpotOrder; open: boolean; onToggle: () => void; owner: string; onResult: (message: string) => void;
}) {
  const date = new Date(order.createdAt);
  const buy = order.side === 'BUY';
  const side = buy ? 'Покупка' : 'Продажа';
  const status = statusLabels[order.status];
  const pair = order.symbol === 'BTCUSDT' ? 'BTC/USDT' : order.symbol;
  const tone = order.status === 'FILLED' ? 'positive' : order.status === 'PARTIALLY_FILLED' ? 'info' : 'neutral';
  return (
    <View style={styles.orderShell} testID={`independent-spot-order-${order.id}`}>
      <Pressable accessibilityRole="button" aria-expanded={open} accessibilityState={{ expanded: open }}
        accessibilityLabel={`${order.symbol}, ${side}, цена ${order.limitPrice}, объём ${order.quantity}, ${status}`}
        onPress={onToggle} style={({ pressed }) => [styles.order, (pressed || open) && styles.orderActive]}>
        <View style={[styles.sideGlyph, buy ? styles.buyGlyph : styles.sellGlyph]}>
          <MaterialIcons name={buy ? 'south-west' : 'north-east'} size={18} color={buy ? colors.positive : colors.negative} />
        </View>
        <View style={styles.orderBody}>
          <View style={styles.orderTop}>
            <View style={styles.priceLine}><Text style={styles.price}>{displayDecimal(order.limitPrice)}</Text></View>
            <Pill label={status} tone={tone} />
          </View>
          <View style={styles.orderSub}>
            <Text style={styles.pair}>{pair} · {side}</Text>
            <View style={styles.orderQuantity}>
              <Text style={styles.metricLabel}>Объём</Text>
              <Text style={styles.qty}>{displayDecimal(order.quantity)}</Text>
            </View>
          </View>
        </View>
        <MaterialIcons name={open ? 'expand-less' : 'expand-more'} size={18} color={colors.textTertiary} />
      </Pressable>
      {open ? (
        <View style={styles.details} testID={`independent-spot-order-details-${order.id}`}>
          {api.sandboxOrderEntryEnabled && (order.status === 'OPEN' || order.status === 'PARTIALLY_FILLED' || cancellationKeys.has(JSON.stringify([owner, order.id]))) ? (
            <CancelOrder order={order} owner={owner} onResult={onResult} />
          ) : null}
          <View style={styles.detailsMetrics}>
            <Detail label="Исполнено" value={order.filledQuantity} />
            <Detail label="Остаток" value={order.remainingQuantity} />
          </View>
          <Text style={styles.metricLabel}>№ {order.id} · {order.timeInForce}{order.createdAt > 0
            ? ` · ${date.toLocaleDateString('ru-RU')} ${formatTime(date)}`
            : ' · Дата неизвестна'}</Text>
        </View>
      ) : null}
    </View>
  );
}

// Keep an uncertain cancellation attached to the same owner and order across navigation.
const cancellationKeys = new Map<string, string>();

function CancelOrder({ order, owner, onResult }: {
  order: IndependentSpotOrder; owner: string; onResult: (message: string) => void;
}) {
  const key = JSON.stringify([owner, order.id]);
  const [confirm, setConfirm] = useState(false);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const retry = cancellationKeys.has(key);

  async function send() {
    if (request.current || (!confirm && !retry)) return;
    const controller = new AbortController();
    request.current = controller;
    const id = cancellationKeys.get(key) ?? newClientOrderId();
    cancellationKeys.set(key, id);
    setBusy(true);
    setMessage('Отмена отправляется…');
    try {
      let receipt = await api.cancelSandboxOrder(order.id, id, controller.signal);
      for (let i = 0; receipt.state === 'PENDING' && i < 12; i++) {
        setMessage('Отмена ожидает обработки…');
        await new Promise((resolve) => setTimeout(resolve, 400));
        receipt = await api.sandboxCommand(receipt.sequence, controller.signal);
      }
      if (controller.signal.aborted) return;
      if (receipt.state === 'PENDING') { setMessage('Отмена в очереди. Проверьте результат.'); return; }
      if (receipt.reason === 'CANCELLED' && receipt.orderId !== order.id) {
        setMessage('Номер заявки в ответе не совпал. Проверьте результат.'); return;
      }
      cancellationKeys.delete(key);
      onResult(receipt.reason === 'CANCELLED' ? 'Тестовая заявка № ' + order.id + ' отменена.'
        : receipt.reason === 'ORDER_NOT_OPEN' ? 'Заявка уже закрыта.' : 'Отмена отклонена: ' + receipt.reason);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && [400, 403, 404, 422].includes(error.status)) {
        cancellationKeys.delete(key);
        setConfirm(false);
        setMessage(error.message);
      } else {
        setMessage('Результат отмены не подтверждён. Повтор использует прежний номер запроса.');
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false);
      request.current = null;
    }
  }

  return <View style={styles.stack}>
    {confirm || retry ? <>
      <Text style={styles.muted}>Отменить остаток {displayDecimal(order.remainingQuantity)} по тестовой заявке № {order.id}?</Text>
      <Button label={retry ? 'Проверить отмену' : 'Подтвердить отмену'} variant="danger" loading={busy} onPress={() => void send()} />
      {!retry ? <Button label="Оставить заявку" variant="secondary" onPress={() => setConfirm(false)} /> : null}
    </> : <Button label="Отменить тестовую заявку" variant="secondary" onPress={() => setConfirm(true)} />}
    {message ? <Text accessibilityLiveRegion="polite" style={styles.muted}>{message}</Text> : null}
  </View>;
}

function Detail({ label, value }: { label: string; value: string }) {
  return <View style={styles.flex}><Text style={styles.metricLabel}>{label}</Text>
    <Text style={styles.qty} selectable>{displayDecimal(value)}</Text></View>;
}

// Preserve each decimal digit from the API; never round through Number.
function displayDecimal(value: string) {
  const [whole, fraction] = value.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, '\u202f');
  return fraction === undefined ? grouped : `${grouped},${fraction}`;
}

const styles = StyleSheet.create({
  stack: { gap: spacing.md },
  balanceCard: { padding: 14, gap: spacing.md },
  ordersCard: { padding: 0, overflow: 'hidden' },
  sectionHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm },
  ordersHead: { paddingHorizontal: spacing.lg, paddingVertical: spacing.sm },
  sectionTitle: { ...typography.title, color: colors.textPrimary },
  eyebrow: { ...typography.micro, color: colors.accent },
  flex: { flex: 1, minWidth: 0 },
  refresh: { minWidth: sizes.touchTarget, minHeight: sizes.touchTarget, borderRadius: radius.pill,
    backgroundColor: colors.accentSoft, alignItems: 'center', justifyContent: 'center' },
  refreshPressed: { backgroundColor: colors.accentMuted },
  dim: { opacity: 0.45 },
  assetGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  assetTile: { flexBasis: 110, flexGrow: 1, flexShrink: 1, minWidth: 0, backgroundColor: colors.surfaceSunken,
    borderRadius: radius.lg, borderColor: colors.hairline, borderWidth: 1, padding: spacing.md, gap: spacing.xxs },
  assetHead: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, marginBottom: spacing.xs },
  assetGlyph: { width: 25, height: 25, borderRadius: radius.pill, backgroundColor: colors.positiveMuted,
    alignItems: 'center', justifyContent: 'center' },
  assetGlyphBtc: { backgroundColor: colors.warningMuted },
  assetGlyphText: { ...typography.bodyStrong, color: colors.positive },
  assetGlyphTextBtc: { color: colors.warning },
  assetName: { ...typography.label, color: colors.textPrimary, flexShrink: 1 },
  assetValue: { ...typography.heading, ...numeric, color: colors.textPrimary },
  metricLabel: { ...typography.label, color: colors.textTertiary },
  allocationTrack: { height: 4, borderRadius: 2, backgroundColor: colors.positiveMuted, overflow: 'hidden', marginVertical: spacing.xs },
  allocationFill: { height: 4, backgroundColor: colors.warning },
  reserve: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'baseline',
    gap: spacing.xs, paddingTop: spacing.xs, marginTop: spacing.xs, borderTopColor: colors.hairline, borderTopWidth: 1 },
  reserveValue: { ...typography.label, ...numeric, color: colors.textSecondary, flexShrink: 1 },
  inset: { paddingHorizontal: spacing.lg, paddingBottom: spacing.md },
  muted: { ...typography.caption, color: colors.textSecondary },
  orderShell: { borderTopWidth: 1, borderTopColor: colors.hairline },
  order: { minHeight: 66, paddingHorizontal: spacing.md, paddingVertical: spacing.sm,
    flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  orderActive: { backgroundColor: colors.surfaceElevated },
  sideGlyph: { width: 33, height: 33, borderRadius: radius.pill,
    alignItems: 'center', justifyContent: 'center' },
  buyGlyph: { backgroundColor: colors.positiveMuted },
  sellGlyph: { backgroundColor: colors.negativeMuted },
  orderBody: { flex: 1, minWidth: 0, gap: spacing.xxs },
  orderTop: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: spacing.xs },
  priceLine: { flexShrink: 1 },
  price: { ...typography.heading, ...numeric, color: colors.textPrimary },
  orderSub: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'baseline', justifyContent: 'space-between', gap: spacing.xs },
  pair: { ...typography.caption, color: colors.textSecondary, flexShrink: 1 },
  orderQuantity: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'baseline', gap: spacing.xs },
  qty: { ...typography.tableCell, ...numeric, color: colors.textPrimary },
  details: { marginHorizontal: spacing.lg, marginBottom: spacing.md, padding: spacing.md,
    borderRadius: radius.md, backgroundColor: colors.surfaceSunken, gap: spacing.sm },
  detailsMetrics: { flexDirection: 'row', gap: spacing.md },
  footer: { paddingHorizontal: spacing.lg, paddingVertical: spacing.md, borderTopWidth: 1, borderTopColor: colors.hairline },
});
