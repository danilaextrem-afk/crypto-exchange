import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { KeyboardAvoidingView, Modal, Platform, Pressable, RefreshControl, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useReduceMotion } from '../ui/motion';

import { ApiError, describeError, newClientOrderId } from '../api/client';
import type { DemoAccount, DemoOrder, OrderSide, TradingPairView } from '../api/contracts';
import { KIND_HINT, KIND_LABEL, STOP_KINDS, buildRequest, EXPIRY_OPTIONS, expiryAt, orderTypeLabel, stopRuleHint, checkOcoLimit, checkStop, isStopKind, needsLimit, needsStop, reserveEstimate, slippageBound, triggerText } from './conditionalForm';
import type { Expiry, FormKind } from './conditionalForm';
import { api } from '../api/runtime';
import { useAuth, useSettings } from '../auth/AuthProvider';
import { Button, DemoBadge, ErrorState, LoadingState } from '../components';
import { colors, numeric, radius, spacing, typography } from '../theme';
import { Amount, Banner, BlackSheet, Card, Chip, Freshness, KeyValue, FeatureCard, Panel, Pill, SectionLabel, Segmented, Tabs, TextField } from '../ui/kit';
import { checkPriceInput, checkQuantityInput, estimateNotional, formatAge, formatAsset, formatDateTime, formatDecimal, formatUsdt, limitReserve } from './format';
import { STATUS_LABEL } from './orderLabels';
import { MarketStatsRow } from './MarketStatsRow';
import { OpenOrdersCard } from './OpenOrdersCard';
import { DepthPanel, TerminalBook } from './OrderBookScreen';
import { PriceSources } from './PriceSources';
import { useLayout } from '../ui/layout';
import { InlineField, Numpad } from '../ui/OrderInputs';
import { applyKey } from '../ui/numpadModel';
import { coinForPair } from '../utils/assetLinks';
import { useFavorites } from '../providers/FavoritesProvider';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { DEFAULT_PANELS, PANELS_KEY, PANEL_LABEL, isDefault, parsePanels, togglePanel } from './terminalPanels';
import type { TerminalPanels } from './terminalPanels';
import { feedLabel, useLiveQuote, useNow, useRemote } from './hooks';
import { CandleChart } from './CandleChart';
import { tickDirection } from './candleModel';
import { showAlert } from '../ui/dialog';
import { setMarketFocus } from '../ai/marketFocus';

export { STATUS_LABEL };

/**
 * Direction of the last price change, shown for a moment after each tick (colour + ▲/▼ arrow, so the
 * meaning does not rest on colour alone). A colour change is not motion, so it stays with Reduce Motion.
 */
function useTick(value: string | null | undefined, symbol: string | null): 'up' | 'down' | null {
  const previous = useRef<{ value: string | null | undefined; symbol: string | null }>({ value, symbol });
  const [direction, setDirection] = useState<'up' | 'down' | null>(null);
  useEffect(() => {
    const before = previous.current;
    previous.current = { value, symbol };
    const next = before.symbol === symbol ? tickDirection(before.value, value) : null;
    setDirection(next);
    if (next === null) return;
    const timer = setTimeout(() => setDirection(null), 900);
    return () => clearTimeout(timer);
  }, [value, symbol]);
  return direction;
}

function TickAmount({ text, direction }: { text: string; direction: 'up' | 'down' | null }) {
  return (
    <View style={styles.tickRow}>
      <Amount text={text} size="title" tone={direction === 'up' ? 'positive' : direction === 'down' ? 'negative' : 'default'} />
      <Text style={[typography.caption, styles.tickArrow, { color: direction === 'up' ? colors.positive : colors.negative, opacity: direction === null ? 0 : 1 }]} accessibilityElementsHidden importantForAccessibility="no">
        {direction === 'down' ? '▼' : '▲'}
      </Text>
    </View>
  );
}

const REJECT_LABEL: Record<string, string> = {
  INSUFFICIENT_FUNDS: 'Недостаточно средств на демо-счёте',
  NO_LIQUIDITY: 'В стакане нет подходящих цен',
  BELOW_MIN_NOTIONAL: 'Сумма меньше минимальной',
  ABOVE_MAX_NOTIONAL: 'Сумма больше максимальной',
};

export function orderStatusTone(order: DemoOrder): 'positive' | 'warning' | 'negative' | 'neutral' {
  if (order.status === 'FILLED') return 'positive';
  if (order.status === 'PARTIALLY_FILLED') return 'warning';
  if (order.status === 'REJECTED') return 'negative';
  return 'neutral'; // NEW, CANCELLED
}

const TONE_COLOR = { positive: colors.positive, warning: colors.warning, negative: colors.negative, neutral: colors.textSecondary } as const;

export function OrderSummary({ order }: { order: DemoOrder }) {
  return (
    <View style={styles.orderRow}>
      <View style={styles.orderMain}>
        <View style={styles.inline}>
          <Pill label={order.side === 'BUY' ? 'Покупка' : 'Продажа'} tone={order.side === 'BUY' ? 'positive' : 'negative'} />
          <Text style={[typography.bodyStrong, styles.text]} numberOfLines={1}>
            {order.symbol.replace(order.quoteAsset, `/${order.quoteAsset}`)}
          </Text>
        </View>
        <Text style={[typography.caption, styles.muted]} numberOfLines={1}>
          {formatDateTime(order.createdAt)}
          {order.type === 'LIMIT' && !order.ocoGroupId ? ` · лимит ${formatDecimal(order.limitPrice, 2)}` : order.type !== 'MARKET' ? ` · ${orderTypeLabel(order)}` : ''}
        </Text>
      </View>
      <View style={styles.orderRight}>
        <Text style={[typography.bodyStrong, numeric, styles.text]}>{formatAsset(order.filledQuantity, order.baseAsset)}</Text>
        <Text style={[typography.caption, { color: TONE_COLOR[orderStatusTone(order)] }]}>
          {STATUS_LABEL[order.status]}
          {order.averagePrice !== null ? ` · ${formatDecimal(order.averagePrice, 2)}` : ''}
        </Text>
      </View>
    </View>
  );
}

interface Props {
  readonly initialSymbol?: string;
  readonly onOpenBook: (symbol: string) => void;
  readonly onOpenHistory: () => void;
  /** Opens Support with a question about this error (AI Support, or the help center without AI). */
  readonly onExplainError?: (question: string) => void;
  /** Opens the coin page of the pair (charts, market data), when the server linked the pair to a coin. */
  readonly onOpenCoin?: (coinId: string) => void;
}

/** Stable empty list: a new [] on every render would re-run the effects that depend on it. */
const NO_PAIRS: readonly TradingPairView[] = [];

/** DEMO trading on live Bybit order books (VeltriX spread applied). Virtual funds only. */
/** An order being sent (kept with its clientOrderId so a retry after a lost connection never doubles it). */
interface PendingOrder {
  readonly clientOrderId: string;
  readonly quantity: string;
  readonly side: OrderSide;
  readonly symbol: string;
  readonly kind: FormKind;
  readonly limitPrice: string | null;
  readonly stopPrice: string | null;
  /** LIMIT only: good till this time (ms); null = till cancelled. Fixed when the order is confirmed. */
  readonly expiresAt: number | null;
}

export function TradeScreen({ initialSymbol, onOpenBook, onOpenHistory, onExplainError, onOpenCoin }: Props) {
  const { config } = useAuth();
  const settings = useSettings();
  const pairs: readonly TradingPairView[] = config?.pairs ?? NO_PAIRS;
  const [symbol, setSymbol] = useState<string | null>(initialSymbol ?? null);
  const coinId = coinForPair(pairs, symbol ?? undefined);
  const favorites = useFavorites();
  useEffect(() => {
    if (symbol === null && pairs.length > 0) setSymbol(pairs.find((p) => p.symbol === initialSymbol)?.symbol ?? pairs[0]?.symbol ?? null);
  }, [pairs, symbol, initialSymbol]);
  const pair = pairs.find((p) => p.symbol === symbol) ?? null;
  useEffect(() => {
    if (symbol !== null) setMarketFocus({ symbol });
  }, [symbol]);
  const quoteState = useLiveQuote(symbol);
  const now = useNow();
  const account = useRemote<DemoAccount>(() => api.account(), []);
  const recent = useRemote(() => api.orders({ limit: 5 }), []);
  const [side, setSide] = useState<OrderSide>('BUY');
  // Desktop terminal (website on a computer): market on the left, order panel on the right.
  const { desktop, width } = useLayout();
  const [ordersTab, setOrdersTab] = useState<'open' | 'recent'>('open');
  const [pad, setPad] = useState<'price' | 'qty' | 'stop' | null>(null);
  const phoneScroll = useRef<ScrollView | null>(null);
  const stackY = useRef(0);
  // The outcome of a press scrolls into view ONCE, when it appears. Later layout changes above it (a
  // line that wraps differently, figures that re-measure) must never pull the user back to it.
  const outcomeY = useRef<number | null>(null);
  const revealed = useRef<string | null>(null);
  // Phase 11: every order type of the form (market, limit, stop-loss, take-profit, stop-limit, OCO).
  const [orderType, setOrderType] = useState<FormKind>('MARKET');
  const [stopText, setStopText] = useState('');
  const reduceMotion = useReduceMotion();
  const [fullChart, setFullChart] = useState(false);
  const [terminalMode, setTerminalMode] = useState<'lite' | 'pro'>('pro');
  // Phase 11: which terminal panels are shown (stored on this device).
  const [panels, setPanels] = useState<TerminalPanels>(DEFAULT_PANELS);
  const [panelsOpen, setPanelsOpen] = useState(false);
  useEffect(() => {
    let alive = true;
    void AsyncStorage.getItem(PANELS_KEY)
      .then((raw) => alive && setPanels(parsePanels(raw)))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);
  const changePanels = (next: TerminalPanels) => {
    setPanels(next);
    void AsyncStorage.setItem(PANELS_KEY, JSON.stringify(next)).catch(() => undefined);
  };
  const { height: windowHeight } = useWindowDimensions();
  /** Why the last «Купить»/«Продать» press did not send (a stop on the wrong side, an OCO target…). */
  const [formError, setFormError] = useState<string | null>(null);
  const [limitText, setLimitText] = useState('');
  const [expiry, setExpiry] = useState<Expiry>('gtc');
  const openOrders = useRemote(() => (symbol === null ? Promise.resolve({ items: [], nextCursor: null }) : api.openOrders(symbol)), [symbol], symbol ?? '');
  // Limit orders fill on the server when the price comes: refresh the list while the screen is open.
  const reloadOpen = openOrders.reload;
  const reloadAccount = account.reload;
  const reloadRecent = recent.reload;
  const openCount = openOrders.data?.items.length ?? 0;
  useEffect(() => {
    if (openCount === 0) return;
    const timer = setInterval(() => {
      void reloadOpen();
      void reloadAccount();
      void reloadRecent();
    }, 5_000);
    return () => clearInterval(timer);
  }, [openCount, reloadOpen, reloadAccount, reloadRecent]);
  const [quantity, setQuantity] = useState('');
  const [touched, setTouched] = useState(false);
  const [pending, setPending] = useState<PendingOrder | null>(null);
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<DemoOrder | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  // Prices, quantity and the outcome belong to ONE pair: switching clears them (a limit price typed for
  // BTC must never end up in an ETH order), and a confirmation open for the previous pair is dismissed.
  const formSymbol = useRef<string | null>(symbol);
  useEffect(() => {
    if (formSymbol.current === symbol) return;
    formSymbol.current = symbol;
    setLimitText('');
    setStopText('');
    setQuantity('');
    setTouched(false);
    setFormError(null);
    setResult(null);
    setSendError(null);
    setPad(null);
    setPending((p) => (p !== null && p.symbol !== symbol ? null : p));
  }, [symbol]);

  const balance = useCallback((asset: string) => account.data?.balances.find((b) => b.asset === asset)?.free ?? '0', [account.data]);
  const lockedOf = useCallback((asset: string) => account.data?.balances.find((b) => b.asset === asset)?.locked ?? '0', [account.data]);
  const live = quoteState.status === 'live' && quoteState.quote !== null;
  const price = quoteState.quote === null ? null : side === 'BUY' ? quoteState.quote.ask : quoteState.quote.bid;
  const check = pair === null ? null : checkQuantityInput(quantity, pair.quantityStep, pair.minQuantity, pair.baseAsset);
  const limit = needsLimit(orderType);
  const stopped = needsStop(orderType);
  const priceCheck = pair === null || !limit ? null : checkPriceInput(limitText, pair.tickSize, pair.quoteAsset);
  const stopInput = pair === null || !stopped ? null : checkPriceInput(stopText, pair.tickSize, pair.quoteAsset);
  const priceNumber = price === null ? null : Number(price);
  const stopRule = !stopped ? null : checkStop(orderType, side, stopInput?.ok ? Number(stopInput.price) : null, priceNumber);
  const ocoRule = orderType !== 'OCO' ? null : checkOcoLimit(side, priceCheck?.ok ? Number(priceCheck.price) : null, priceNumber);
  const slippagePercent = Number(config?.demo.defaultMaxSlippagePercent ?? '1');
  const effectivePrice = limit ? (priceCheck?.ok ? priceCheck.price : null) : stopped ? (stopInput?.ok ? stopInput.price : null) : price;
  const estimate = check?.ok && effectivePrice !== null ? estimateNotional(check.quantity, effectivePrice) : null;
  const feed = feedLabel(quoteState);
  const askTick = useTick(quoteState.quote?.ask, symbol);
  const bidTick = useTick(quoteState.quote?.bid, symbol);
  const fee = config?.demo.feePercent ?? '0';
  const reserve =
    orderType === 'LIMIT'
      ? check?.ok && priceCheck?.ok
        ? limitReserve(side, check.quantity, priceCheck.price, fee)
        : null
      : stopped && check?.ok && pair !== null
        ? (() => {
            const value = reserveEstimate(orderType, side, Number(check.quantity), { stop: stopInput?.ok ? Number(stopInput.price) : null, limit: priceCheck?.ok ? Number(priceCheck.price) : null, slippagePercent, tick: Number(pair.tickSize), feePercent: Number(fee) });
            return value === null ? null : side === 'SELL' ? check.quantity : value.toFixed(8);
          })()
        : null;

  const submit = useCallback(
    async (order: PendingOrder) => {
      setSending(true);
      setSendError(null);
      setPending(order);
      try {
        const built = buildRequest(order.kind, order);
        const response = built.kind === 'oco' ? await api.placeOco(built.body) : await api.placeOrder(built.body);
        setResult('orders' in response ? (response.orders[0] ?? null) : response.order);
        setPending(null);
        setQuantity('');
        setTouched(false);
        account.setData({ ...(account.data as DemoAccount), balances: response.balances });
        void recent.reload();
        void openOrders.reload();
      } catch (error) {
        // Unknown outcome (connection lost) -> keep the same clientOrderId: a retry can never execute twice.
        if (error instanceof ApiError && error.isOffline) setSendError('Связь прервалась, результат неизвестен. Повтор безопасен: заявка не исполнится дважды.');
        else {
          setPending(null);
          setSendError(describeError(error));
        }
      } finally {
        setSending(false);
      }
    },
    [account, recent, openOrders],
  );

  /** Places an order of the given side (the phone has separate «Продать» / «Купить» buttons). */
  const placeSide = useCallback(
    (orderSide: OrderSide) => {
      setTouched(true);
      if (orderSide !== side) setSide(orderSide);
      if (pair === null || check === null || !check.ok || !live) return;
      if (limit && (priceCheck === null || !priceCheck.ok)) return;
      if (stopped && (stopInput === null || !stopInput.ok)) return;
      // The stop rule depends on the side: check it for the side that was pressed.
      const sideCurrent = quoteState.quote === null ? null : Number(orderSide === 'BUY' ? quoteState.quote.ask : quoteState.quote.bid);
      const stopVerdict = stopped ? checkStop(orderType, orderSide, Number(stopInput?.ok ? stopInput.price : 0), sideCurrent) : { ok: true as const };
      const ocoVerdict = orderType === 'OCO' ? checkOcoLimit(orderSide, priceCheck?.ok ? Number(priceCheck.price) : null, sideCurrent) : { ok: true as const };
      if (!stopVerdict.ok || !ocoVerdict.ok) {
        setFormError(`${orderSide === 'BUY' ? 'Покупка' : 'Продажа'}: ${!stopVerdict.ok ? stopVerdict.message : !ocoVerdict.ok ? ocoVerdict.message : ''}`);
        return;
      }
      setFormError(null);
      const limitPrice = limit && priceCheck?.ok ? priceCheck.price : null;
      const stopPrice = stopped && stopInput?.ok ? stopInput.price : null;
      const sidePrice = quoteState.quote === null ? null : orderSide === 'BUY' ? quoteState.quote.ask : quoteState.quote.bid;
      const at = limitPrice ?? stopPrice ?? sidePrice;
      const sideEstimate = at === null ? null : estimateNotional(check.quantity, at);
      const order: PendingOrder = { clientOrderId: newClientOrderId(), quantity: check.quantity, side: orderSide, symbol: pair.symbol, kind: orderType, limitPrice, stopPrice, expiresAt: orderType === 'LIMIT' ? expiryAt(expiry, Date.now()) : null };
      if (!settings.confirmOrders) {
        void submit(order);
        return;
      }
      const total = sideEstimate === null ? '' : `\n≈ ${formatDecimal(sideEstimate, 2)} ${pair.quoteAsset} + комиссия ${formatDecimal(fee, 4)}%`;
      const bound = stopPrice !== null && (orderType === 'STOP_MARKET' || orderType === 'TAKE_PROFIT' || orderType === 'OCO') ? slippageBound(orderSide, Number(stopPrice), slippagePercent, Number(pair.tickSize)) : null;
      const how =
        orderType === 'OCO'
          ? `OCO: цель ${formatDecimal(limitPrice, 2)} или стоп ${formatDecimal(stopPrice, 2)} ${pair.quoteAsset}. ${triggerText('STOP_MARKET', orderSide, formatDecimal(stopPrice, 2), sideCurrent)} Сработала одна — вторая отменяется. Один резерв на обе.`
          : stopPrice !== null
            ? `${KIND_LABEL[orderType]}. ${triggerText(orderType, orderSide, formatDecimal(stopPrice, 2), sideCurrent)} ${orderType === 'STOP_LIMIT' ? `Затем лимит ${formatDecimal(limitPrice, 2)} ${pair.quoteAsset}.` : `Исполнится не хуже ${formatDecimal(String(bound), 2)} ${pair.quoteAsset} (граница проскальзывания).`} Резерв ставится сейчас и вернётся при отмене.`
            : limitPrice !== null
              ? `Лимит ${formatDecimal(limitPrice, 2)} ${pair.quoteAsset}: исполнится по этой цене или лучше. ${expiry === 'gtc' ? 'Действует до отмены.' : `Действует ${expiry === '1d' ? '1 день' : '7 дней'}, затем закроется со статусом «Истекла».`} Резерв вернётся при отмене или по истечении срока.`
              : 'По рынку.';
      showAlert(`DEMO: ${orderSide === 'BUY' ? 'купить' : 'продать'} ${formatDecimal(check.quantity)} ${pair.baseAsset}?`, `${how} Виртуальные средства.${total}`, [
        { text: 'Отмена', style: 'cancel' },
        { text: orderSide === 'BUY' ? 'Купить' : 'Продать', onPress: () => void submit(order) },
      ]);
    },
    [pair, check, live, side, settings.confirmOrders, fee, submit, limit, priceCheck, orderType, quoteState.quote, stopped, stopInput, slippagePercent, expiry],
  );
  const onPress = useCallback(() => placeSide(side), [placeSide, side]);

  const cancelOrder = useCallback(
    async (order: DemoOrder) => {
      const response = await api.cancelOrder(order.orderId);
      if (account.data !== null) account.setData({ ...account.data, balances: response.balances });
      if (result?.orderId === order.orderId) setResult(response.order);
      await Promise.all([openOrders.reload(), recent.reload()]);
    },
    [account, openOrders, recent, result],
  );
  const pairOpenOrders = useMemo(() => openOrders.data?.items ?? [], [openOrders.data]);
  // A waiting stop is drawn at its trigger; everything else at its limit.
  const orderLines = useMemo(() => pairOpenOrders.map((o) => ({ id: o.orderId, price: (o.triggered === false ? o.stopPrice : o.limitPrice) ?? '0', side: o.side })), [pairOpenOrders]);

  const ageText = useMemo(() => (quoteState.receivedAt === null ? '—' : formatAge(Math.max(0, now - quoteState.receivedAt))), [now, quoteState.receivedAt]);

  if (config === null) return <LoadingState message="Загружаем торговые пары…" />;
  if (pairs.length === 0) return <ErrorState title="Нет торговых пар" message="Сервер не вернул ни одной пары." />;

  const quoteAsset = pair?.quoteAsset ?? 'USDT';
  const baseAsset = pair?.baseAsset ?? '';
  const setPercent = (share: number) => {
    // A share of what is available: the quote balance at the current price for a buy, the coin for a sell.
    if (pair === null) return;
    const step = Number(pair.quantityStep);
    const decimals = (pair.quantityStep.split('.')[1] ?? '').replace(/0+$/, '').length;
    const px = Number(effectivePrice ?? price ?? '0');
    const available = side === 'BUY' ? (px > 0 ? Number(balance(pair.quoteAsset)) / px / (1 + Number(fee) / 100) : 0) : Number(balance(pair.baseAsset));
    const raw = Math.floor((available * share) / step) * step;
    setQuantity(raw > 0 ? raw.toFixed(decimals) : '0');
    setResult(null);
  };

  // Phase 11: favourite pairs — the coin of the pair in «Избранное» (synced with the account): first and starred.
  const favOf = (p: TradingPairView) => {
    const id = coinForPair(pairs, p.symbol);
    return id !== null && favorites.isFavorite(id);
  };
  const orderedPairs = [...pairs].sort((a, b) => Number(favOf(b)) - Number(favOf(a)));
  const pairPicker = (
    <Segmented options={orderedPairs.map((p) => ({ value: p.symbol, label: `${favOf(p) ? '★ ' : ''}${p.baseAsset}/${p.quoteAsset}` }))} value={symbol ?? ''} onChange={(next) => { setSymbol(next); setResult(null); setSendError(null); }} accessibilityLabel="Торговая пара" />
  );
  const favoriteNow = coinId !== null && favorites.isFavorite(coinId);
  const favoriteButton =
    coinId !== null ? (
      <Pressable accessibilityRole="button" accessibilityLabel={favoriteNow ? 'Убрать пару из избранного' : 'Добавить пару в избранное'} accessibilityState={{ selected: favoriteNow }} onPress={() => favorites.toggleFavorite(coinId)} hitSlop={8}>
        <Text style={[typography.label, { color: favoriteNow ? colors.accent : colors.textSecondary }]}>{favoriteNow ? '★ В избранном' : '☆ В избранное'}</Text>
      </Pressable>
    ) : null;

  const links = (
    <View style={styles.links}>
      {favoriteButton}
      {onOpenCoin !== undefined && coinId !== null ? (
        <Pressable accessibilityRole="button" accessibilityLabel="Открыть страницу монеты" onPress={() => onOpenCoin(coinId)} hitSlop={8}>
          <Text style={[typography.label, { color: colors.accent }]}>О монете →</Text>
        </Pressable>
      ) : null}
      {desktop ? null : (
        <Pressable accessibilityRole="button" accessibilityLabel="Открыть стакан" onPress={() => symbol !== null && onOpenBook(symbol)} hitSlop={8}>
          <Text style={[typography.label, { color: colors.accent }]}>Стакан →</Text>
        </Pressable>
      )}
    </View>
  );

  // Phone quote card keeps the pair, price and market status together.
  const priceSheet = (
    <FeatureCard style={styles.priceSheet}>
      <View style={styles.between}>
        <Text style={[typography.title, styles.ink]}>{pair === null ? '—' : `${pair.baseAsset}/${pair.quoteAsset}`}</Text>
        <View style={styles.sheetLive} accessibilityLabel={`Котировка: ${feed.label}`}>
          <View style={[styles.sheetDot, { opacity: feed.dot === 'live' ? 1 : 0.35 }]} />
          <Text style={[typography.micro, styles.ink]}>{feed.label}</Text>
        </View>
      </View>
      <Text style={[typography.caption, styles.inkMuted]}>Покупка VeltriX</Text>
      <View style={[styles.tickRow, !live && styles.dimmed]}>
        <Text style={[styles.sheetPrice, numeric]} numberOfLines={1} adjustsFontSizeToFit>
          {formatDecimal(quoteState.quote?.ask, 2, 2)}
        </Text>
        <Text style={[typography.heading, styles.ink, { opacity: live && askTick !== null ? 1 : 0 }]} accessibilityElementsHidden importantForAccessibility="no">
          {askTick === 'down' ? '▼' : '▲'}
        </Text>
      </View>
      <Text style={[typography.bodyStrong, numeric, styles.ink]}>Продажа {formatDecimal(quoteState.quote?.bid, 2, 2)}</Text>
      {quoteState.quote !== null ? (
        <Text style={[typography.caption, styles.inkMuted]}>
          Bybit {formatDecimal(quoteState.quote.source.ask, 2, 2)} / {formatDecimal(quoteState.quote.source.bid, 2, 2)} · спред {formatDecimal(quoteState.quote.spread.askPercent, 3)}% · {ageText}
        </Text>
      ) : null}
      {pair !== null ? <MarketStatsRow symbol={pair.symbol} baseAsset={pair.baseAsset} onSheet /> : null}
      <View style={styles.sheetLinks}>
        {onOpenCoin !== undefined && coinId !== null ? (
          <Pressable accessibilityRole="button" accessibilityLabel="Открыть страницу монеты" onPress={() => onOpenCoin(coinId)} hitSlop={8} style={styles.sheetLink}>
            <Text style={[typography.label, styles.ink]}>О монете →</Text>
          </Pressable>
        ) : null}
        <Pressable accessibilityRole="button" accessibilityLabel="Открыть стакан" onPress={() => symbol !== null && onOpenBook(symbol)} hitSlop={8} style={styles.sheetLink}>
          <Text style={[typography.label, styles.ink]}>Стакан →</Text>
        </Pressable>
        {coinId !== null ? (
          <Pressable accessibilityRole="button" accessibilityLabel={favoriteNow ? 'Убрать пару из избранного' : 'Добавить пару в избранное'} accessibilityState={{ selected: favoriteNow }} onPress={() => favorites.toggleFavorite(coinId)} hitSlop={8} style={styles.sheetLink}>
            <Text style={[typography.label, styles.ink]}>{favoriteNow ? '★' : '☆'}</Text>
          </Pressable>
        ) : null}
      </View>
      {!live && quoteState.quote !== null ? <Text style={[typography.caption, styles.ink]}>Цены выше — последние полученные, торговля приостановлена до восстановления данных.</Text> : null}
    </FeatureCard>
  );

  // Desktop: one dense bar instead of the quote card — pair, prices, 24h statistics, live state.
  const pairBar = (
    <Panel style={styles.pairBar} glow={live}>
      <View style={styles.pairBarRow}>
        <View style={styles.pairPick}>{pairPicker}</View>
        <View style={[styles.barPrices, !live && styles.dimmed]}>
          <View>
            <Text style={[typography.micro, styles.muted]}>Покупка</Text>
            <TickAmount text={formatDecimal(quoteState.quote?.ask, 2, 2)} direction={live ? askTick : null} />
          </View>
          <View>
            <Text style={[typography.micro, styles.muted]}>Продажа</Text>
            <TickAmount text={formatDecimal(quoteState.quote?.bid, 2, 2)} direction={live ? bidTick : null} />
          </View>
        </View>
        <View style={styles.barStats}>{pair !== null ? <MarketStatsRow symbol={pair.symbol} baseAsset={pair.baseAsset} /> : null}</View>
        <View style={styles.barRight}>
          <Freshness state={feed.dot} label={feed.label} />
          {links}
          <Pressable accessibilityRole="button" accessibilityLabel="Настроить панели терминала" accessibilityState={{ expanded: panelsOpen }} onPress={() => setPanelsOpen((v) => !v)} hitSlop={8}>
            <Text style={[typography.label, { color: panelsOpen || !isDefault(panels) ? colors.accent : colors.textSecondary }]}>Панели ▾</Text>
          </Pressable>
        </View>
      </View>
      {panelsOpen ? (
        <View style={styles.panelChips} accessibilityLabel="Панели терминала">
          {(['book', 'depth', 'sources', 'orders', 'account', 'formLeft'] as const).map((key) => (
            <Chip key={key} label={PANEL_LABEL[key]} selected={panels[key]} onPress={() => changePanels(togglePanel(panels, key))} accessibilityLabel={key === 'formLeft' ? `Форма заявки слева: ${panels[key] ? 'включено' : 'выключено'}` : `${PANEL_LABEL[key]}: ${panels[key] ? 'показано, нажмите чтобы скрыть' : 'скрыто, нажмите чтобы показать'}`} />
          ))}
          {!isDefault(panels) ? <Chip label="Сбросить" onPress={() => changePanels(DEFAULT_PANELS)} accessibilityLabel="Вернуть панели по умолчанию" /> : null}
        </View>
      ) : null}
      <Text style={[typography.caption, styles.muted]} numberOfLines={1}>
        {quoteState.quote !== null ? `Bybit ${formatDecimal(quoteState.quote.source.ask, 2, 2)} / ${formatDecimal(quoteState.quote.source.bid, 2, 2)} · спред VeltriX ${formatDecimal(quoteState.quote.spread.askPercent, 3)}% · ${ageText}` : 'Ждём котировку…'}
        {!live && quoteState.quote !== null ? ' · торговля приостановлена до восстановления данных' : ''}
      </Text>
    </Panel>
  );

  const viewSelector = (
    <Segmented
      options={[{ value: 'lite', label: 'Lite' }, { value: 'pro', label: 'Pro' }]}
      value={terminalMode}
      onChange={setTerminalMode}
      accessibilityLabel="Режим терминала"
    />
  );
  const chart = symbol !== null && terminalMode === 'pro' ? <CandleChart symbol={symbol} orderLines={orderLines} height={desktop ? 430 : 240} terminal={desktop} onFullscreen={() => setFullChart(true)} /> : null;
  // Phase 11: the chart full screen — the same chart (indicators, order lines), as tall as the window allows.
  const fullscreen =
    symbol !== null && fullChart ? (
      <Modal visible animationType={reduceMotion ? 'none' : 'slide'} onRequestClose={() => setFullChart(false)}>
        <SafeAreaView style={styles.fullChart}>
          <ScrollView contentContainerStyle={styles.fullChartContent}>
            <Text accessibilityRole="header" style={[typography.heading, styles.text]}>
              {pair?.baseAsset}/{pair?.quoteAsset}
            </Text>
            <CandleChart symbol={symbol} orderLines={orderLines} height={Math.max(260, windowHeight - (desktop ? 260 : 330))} terminal={desktop} phoneTools={!desktop} onClose={() => setFullChart(false)} />
          </ScrollView>
        </SafeAreaView>
      </Modal>
    ) : null;

  const balancesBlock =
    account.error !== null && account.data === null ? (
      <Banner tone="error" title="Баланс не загружен" message={describeError(account.error)} action={{ label: 'Повторить', onPress: () => void account.reload() }} />
    ) : (
      <>
        <View style={styles.balances}>
          <KeyValue label={`Доступно ${quoteAsset}`} value={settings.hideBalances ? '••••' : formatDecimal(balance(quoteAsset), 2, 2)} />
          <KeyValue label={`Доступно ${baseAsset}`} value={settings.hideBalances ? '••••' : formatDecimal(balance(baseAsset), 8)} />
        </View>
        {pair !== null && !settings.hideBalances && (lockedOf(pair.quoteAsset) !== '0' || lockedOf(pair.baseAsset) !== '0') ? (
          <Text style={[typography.caption, numeric, styles.muted]}>
            В резерве заявок: {[lockedOf(pair.quoteAsset) !== '0' ? `${formatDecimal(lockedOf(pair.quoteAsset), 4, 2)} ${pair.quoteAsset}` : null, lockedOf(pair.baseAsset) !== '0' ? `${formatDecimal(lockedOf(pair.baseAsset), 8)} ${pair.baseAsset}` : null].filter(Boolean).join(' · ')}
          </Text>
        ) : null}
      </>
    );

  const sideToggle = (
    <View style={styles.sideToggle} accessibilityRole="tablist" accessibilityLabel="Направление">
      {(['BUY', 'SELL'] as const).map((value) => {
        const active = side === value;
        const buy = value === 'BUY';
        return (
          <Pressable
            key={value}
            accessibilityRole="tab"
            accessibilityState={{ selected: active }}
            onPress={() => setSide(value)}
            style={[styles.sideButton, active && (buy ? styles.sideBuy : styles.sideSell)]}
          >
            <Text style={[typography.bodyStrong, { color: active ? (buy ? colors.positive : colors.negative) : colors.textSecondary }]}>{buy ? 'Купить' : 'Продать'}</Text>
          </Pressable>
        );
      })}
    </View>
  );

  const resultCard =
    result !== null ? (
      <Card style={styles.result} accent={result.status !== 'REJECTED'}>
        <View style={styles.between}>
          <Text style={[typography.heading, styles.text]}>{STATUS_LABEL[result.status]}</Text>
          <DemoBadge />
        </View>
        {result.status === 'REJECTED' ? (
          <>
            <Text style={[typography.body, { color: colors.negative }]}>{REJECT_LABEL[result.rejectReason ?? ''] ?? 'Заявка отклонена'}. Баланс не изменился.</Text>
            {onExplainError !== undefined ? (
              <Text
                accessibilityRole="link"
                onPress={() => onExplainError(`Почему отклонена демо-заявка: «${REJECT_LABEL[result.rejectReason ?? ''] ?? 'Заявка отклонена'}»?`)}
                style={[typography.bodyStrong, { color: colors.accent }]}
              >
                Что это значит?
              </Text>
            ) : null}
          </>
        ) : result.open && result.triggered === false ? (
          <Text style={[typography.body, styles.muted]}>
            {orderTypeLabel(result)}: заявка ждёт цену срабатывания {formatDecimal(result.stopPrice ?? null, 2, 2)} {result.quoteAsset}
            {result.ocoGroupId ? ' (вместе со второй заявкой OCO)' : ''}. Зарезервировано {result.lockedAsset === result.quoteAsset ? `${formatDecimal(result.lockedAmount, 4, 2)} ${result.quoteAsset}` : formatAsset(result.lockedAmount, result.lockedAsset)}; при отмене резерв вернётся.
          </Text>
        ) : result.open && result.filledQuantity === '0' ? (
          <Text style={[typography.body, styles.muted]}>
            {result.ocoGroupId ? 'OCO выставлена. ' : ''}Заявка ждёт цену {formatDecimal(result.limitPrice, 2, 2)} {result.quoteAsset}. Зарезервировано {result.lockedAsset === result.quoteAsset ? `${formatDecimal(result.lockedAmount, 4, 2)} ${result.quoteAsset}` : formatAsset(result.lockedAmount, result.lockedAsset)}; при отмене резерв вернётся.
          </Text>
        ) : (
          <>
            <View style={styles.balances}>
              <KeyValue label="Исполнено" value={formatAsset(result.filledQuantity, result.baseAsset)} />
              <KeyValue label="Средняя цена" value={formatDecimal(result.averagePrice, 2, 2)} />
            </View>
            <View style={styles.balances}>
              <KeyValue label="Сумма" value={formatUsdt(result.notional)} />
              <KeyValue label="Комиссия" value={formatUsdt(result.fee, 4)} tone="muted" />
            </View>
            {result.type === 'LIMIT' && result.open ? <Text style={[typography.caption, { color: colors.warning }]}>Остаток {formatAsset(result.remainingQuantity, result.baseAsset)} ждёт цену {formatDecimal(result.limitPrice, 2, 2)}.</Text> : null}
            {result.type === 'MARKET' && result.status === 'PARTIALLY_FILLED' ? <Text style={[typography.caption, { color: colors.warning }]}>Часть не исполнена ({formatAsset(result.remainingQuantity, result.baseAsset)}): не хватило объёма стакана в пределах допустимого проскальзывания. Остаток отменён.</Text> : null}
            <Text style={[typography.caption, styles.muted]}>Издержки спреда: {formatUsdt(result.spreadCost, 4)} · исполнено по {result.fills.length} уровн. стакана</Text>
          </>
        )}
      </Card>
    ) : null;

  // Phase 11: the type picker — «Лимит / По рынку / Стоп», and the stop kinds under «Стоп».
  const pickType = (next: string) => {
    const kind: FormKind = next === 'STOP' ? (isStopKind(orderType) ? orderType : 'STOP_MARKET') : (next as FormKind);
    setOrderType(kind);
    setResult(null);
    setFormError(null);
    if (needsLimit(kind) && limitText === '' && price !== null) setLimitText(price);
    if (!needsLimit(kind) && pad === 'price') setPad(null);
    if (!needsStop(kind) && pad === 'stop') setPad(null);
  };
  const stopKinds = isStopKind(orderType) ? (
    <View style={styles.stopKinds}>
      <View style={styles.kindChips} accessibilityRole="radiogroup" accessibilityLabel="Вид стоп-заявки">
        {STOP_KINDS.map((k) => (
          <Chip key={k} label={KIND_LABEL[k]} selected={orderType === k} onPress={() => pickType(k)} accessibilityLabel={`${KIND_LABEL[k]}${orderType === k ? ', выбрано' : ''}`} />
        ))}
      </View>
      <Text style={[typography.caption, styles.muted]}>{KIND_HINT[orderType]}</Text>
    </View>
  ) : null;
  const stopError = touched ? (stopInput !== null && !stopInput.ok ? stopInput.message : stopRule !== null && !stopRule.ok ? stopRule.message : null) : null;
  const limitError = touched ? (priceCheck !== null && !priceCheck.ok ? priceCheck.message : ocoRule !== null && !ocoRule.ok ? ocoRule.message : null) : null;
  const stopHint = desktop
    ? stopped && stopInput?.ok
      ? triggerText(orderType, side, formatDecimal(stopInput.price, 2), priceNumber)
      : `Сейчас ${formatDecimal(price, 2, 2)}`
    : stopRuleHint(orderType, formatDecimal(quoteState.quote?.bid ?? null, 2, 2), formatDecimal(quoteState.quote?.ask ?? null, 2, 2));
  const limitLabel = orderType === 'OCO' ? 'Цель (лимит)' : orderType === 'STOP_LIMIT' ? 'Лимит после срабатывания' : 'Цена';
  const typeOptions = [{ value: 'LIMIT', label: 'Лимит' }, { value: 'MARKET', label: 'По рынку' }, { value: 'STOP', label: 'Стоп' }] as const;
  const typeValue = isStopKind(orderType) ? 'STOP' : orderType;

  const orderForm = (
    <>
      {sideToggle}
      <View style={styles.typeRow}>
        <Segmented options={typeOptions} value={typeValue} onChange={pickType} accessibilityLabel="Тип заявки" />
      </View>
      {stopKinds}
      {stopped ? (
        <View style={styles.formTop}>
          <TextField
            label={`Стоп (срабатывание), ${quoteAsset}`}
            value={stopText}
            onChangeText={(text) => {
              setStopText(text);
              setResult(null);
            }}
            keyboardType="decimal-pad"
            placeholder={price ?? '0'}
            error={stopError}
            hint={stopHint}
          />
          {price !== null ? (
            <Pressable accessibilityRole="button" accessibilityLabel="Подставить текущую цену в стоп" onPress={() => setStopText(price)} hitSlop={8} style={styles.allButton}>
              <Text style={[typography.label, { color: colors.accent }]}>Сейчас</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
      {limit ? (
        <View style={styles.formTop}>
          <TextField
            label={`${limitLabel}, ${quoteAsset}`}
            value={limitText}
            onChangeText={(text) => {
              setLimitText(text);
              setResult(null);
            }}
            keyboardType="decimal-pad"
            placeholder={price ?? '0'}
            error={limitError}
            hint={`${side === 'BUY' ? 'Купится по этой цене или ниже' : 'Продастся по этой цене или выше'} · сейчас ${formatDecimal(price, 2, 2)}`}
          />
          {price !== null ? (
            <Pressable accessibilityRole="button" accessibilityLabel="Подставить текущую цену" onPress={() => setLimitText(price)} hitSlop={8} style={styles.allButton}>
              <Text style={[typography.label, { color: colors.accent }]}>Сейчас</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
      {orderType === 'LIMIT' ? (
        <View style={styles.typeRow}>
          <Segmented options={EXPIRY_OPTIONS.map((o) => ({ value: o.value, label: o.label }))} value={expiry} onChange={(next) => { setExpiry(next as Expiry); setResult(null); }} accessibilityLabel="Срок действия заявки" />
        </View>
      ) : null}
      <View style={styles.formTop}>
        <TextField
          label={`Количество, ${baseAsset}`}
          value={quantity}
          onChangeText={(text) => {
            setQuantity(text);
            setResult(null);
          }}
          keyboardType="decimal-pad"
          placeholder={pair === null ? '0' : formatDecimal(pair.minQuantity)}
          error={touched && check !== null && !check.ok ? check.message : null}
          hint={
            pair === null
              ? undefined
              : `Шаг ${formatDecimal(pair.quantityStep)} · минимум ${formatDecimal(pair.minQuantity)} · комиссия ${formatDecimal(fee, 4)}%${reserve !== null ? ` · резерв ${side === 'BUY' ? `${formatDecimal(reserve, 4, 2)} ${pair.quoteAsset}` : `${formatDecimal(reserve)} ${pair.baseAsset}`}` : ''}`
          }
        />
        {side === 'SELL' && pair !== null && balance(pair.baseAsset) !== '0' ? (
          <Pressable accessibilityRole="button" accessibilityLabel="Продать всё" onPress={() => setQuantity(balance(pair.baseAsset))} hitSlop={8} style={styles.allButton}>
            <Text style={[typography.label, { color: colors.accent }]}>Всё</Text>
          </Pressable>
        ) : null}
      </View>
      <View style={styles.percents} accessibilityLabel="Доля доступного баланса">
        {[0.25, 0.5, 0.75, 1].map((share) => (
          <Chip key={share} label={`${share * 100}%`} onPress={() => setPercent(share)} accessibilityLabel={`${share * 100}% доступного ${side === 'BUY' ? quoteAsset : baseAsset}`} />
        ))}
      </View>
      <View style={styles.summary}>
        <Text style={[typography.caption, styles.muted]}>Сумма ≈</Text>
        <Text style={[typography.bodyStrong, numeric, styles.text]}>{estimate !== null ? `${formatDecimal(estimate, 2, 2)} ${quoteAsset}` : '—'}</Text>
      </View>
      <Button
        label={pending !== null && sendError !== null ? 'Повторить отправку' : `${limit || stopped ? 'Выставить: ' : ''}${side === 'BUY' ? (limit || stopped ? 'покупка' : 'Купить') : limit || stopped ? 'продажа' : 'Продать'} ${baseAsset}`}
        onPress={pending !== null && sendError !== null ? () => void submit(pending) : onPress}
        loading={sending}
        disabled={!live && pending === null}
        accessibilityHint="Демо-заявка, реальные деньги не используются"
      />
      {!live ? <Text style={[typography.caption, styles.notice]}>Кнопка доступна, когда котировка LIVE: заявки по устаревшим ценам не принимаются.</Text> : null}
      {formError !== null ? <Text accessibilityLiveRegion="polite" style={[typography.caption, styles.formError]}>{formError}</Text> : null}
      {sendError !== null ? (
        <View style={styles.gap}>
          <Banner
            tone="error"
            title="Заявка не отправлена"
            message={sendError}
            action={onExplainError !== undefined ? { label: 'Что это значит?', onPress: () => onExplainError(`Что значит ошибка при демо-заявке: «${sendError}»?`) } : undefined}
          />
        </View>
      ) : null}
      {resultCard}
    </>
  );

  const historyLink = (
    <Pressable accessibilityRole="button" onPress={onOpenHistory} hitSlop={8}>
      <Text style={[typography.label, { color: colors.accent }]}>Вся история →</Text>
    </Pressable>
  );
  const recentList =
    recent.data === null ? (
      recent.error !== null ? <Banner tone="error" title="История не загружена" message={describeError(recent.error)} action={{ label: 'Повторить', onPress: () => void recent.reload() }} /> : <LoadingState message="Загружаем заявки…" />
    ) : recent.data.items.length === 0 ? (
      <Text style={[typography.body, styles.muted]}>Заявок пока нет. Первая сделка займёт пару секунд.</Text>
    ) : (
      <View>{recent.data.items.map((order) => <OrderSummary key={order.orderId} order={order} />)}</View>
    );
  const footnote = (
    <Text style={[typography.caption, styles.footnote]}>
      Цены VeltriX — цены стакана Bybit со спредом: покупка дороже, продажа дешевле, округление в пользу VeltriX. Только DEMO: реальные деньги не используются.
    </Text>
  );

  if (desktop) {
    // Desktop terminal: pair bar on top; chart | order book & trades | order panel; orders under the chart.
    const wide = width >= 1280;
    const book = symbol !== null && panels.book && terminalMode === 'pro' ? (
      <Panel style={wide ? styles.bookCol : styles.bookBelow}>
        <TerminalBook symbol={symbol} rows={wide ? 11 : 8} />
      </Panel>
    ) : null;
    const formColumn = (
      <View style={styles.formCol}>
        {panels.account ? (
          <Panel title="Демо-счёт" right={<DemoBadge />}>
            {balancesBlock}
          </Panel>
        ) : null}
        <Panel title="Новая заявка">{orderForm}</Panel>
        {footnote}
      </View>
    );
    return (
      <ScrollView contentContainerStyle={styles.terminal} refreshControl={<RefreshControl tintColor={colors.accent} refreshing={account.refreshing} onRefresh={() => void Promise.all([account.reload(), recent.reload()])} />}>
        {fullscreen}
        <View style={styles.modeControl}>{viewSelector}</View>
        {pairBar}
        <View style={styles.terminalRow}>
          {panels.formLeft ? formColumn : null}
          <View style={styles.mainCol}>
            {chart !== null ? <Panel>{chart}</Panel> : symbol !== null ? (
              <Button compact label="График на весь экран" variant="secondary" onPress={() => setFullChart(true)} />
            ) : null}
            {terminalMode === 'pro' && panels.depth && symbol !== null ? (
              <Panel>
                <DepthPanel symbol={symbol} />
              </Panel>
            ) : null}
            {terminalMode === 'pro' && panels.sources && symbol !== null ? (
              <Panel>
                <PriceSources symbol={symbol} />
              </Panel>
            ) : null}
            {wide ? null : book}
            {panels.orders ? (
            <Panel padded={false}>
              <View style={styles.ordersHead}>
                <Tabs
                  options={[
                    { value: 'open', label: 'Открытые заявки', count: pairOpenOrders.length },
                    { value: 'recent', label: 'Последние заявки' },
                  ]}
                  value={ordersTab}
                  onChange={(v) => setOrdersTab(v as 'open' | 'recent')}
                  accessibilityLabel="Заявки"
                />
                <View style={styles.flex} />
                {historyLink}
              </View>
              <View style={styles.ordersBody}>
                {ordersTab === 'open' ? (
                  pairOpenOrders.length > 0 ? <OpenOrdersCard orders={pairOpenOrders} onCancel={cancelOrder} confirm={settings.confirmOrders} /> : <Text style={[typography.body, styles.muted]}>Открытых лимитных заявок по {pair === null ? 'паре' : `${pair.baseAsset}/${pair.quoteAsset}`} нет.</Text>
                ) : (
                  recentList
                )}
              </View>
            </Panel>
            ) : null}
          </View>
          {wide ? book : null}
          {panels.formLeft ? null : formColumn}
        </View>
      </ScrollView>
    );
  }

  // Phone layout keeps the chart, order form, quote and keypad in their existing order.
  const retry = pending !== null && sendError !== null;
  // The numpad is DOCKED under the scrolling content, like a system keyboard: it is always fully on
  // screen (on Android the earlier in-content numpad slid under the tab bar when the form above it
  // grew). When it opens, the content scrolls so that the order fields are at the top.
  const openPad = (which: 'price' | 'qty' | 'stop') => {
    setPad(which);
    phoneScroll.current?.scrollTo({ y: Math.max(0, stackY.current - spacing.sm), animated: true });
  };
  const outcomeKey = sendError !== null ? `error:${sendError}` : result !== null ? `${result.orderId}:${result.status}` : null;
  const revealOutcome = () => {
    if (outcomeKey === null || outcomeY.current === null || revealed.current === outcomeKey) return;
    revealed.current = outcomeKey;
    phoneScroll.current?.scrollTo({ y: Math.max(0, outcomeY.current - spacing.md), animated: true });
  };
  if (outcomeKey === null) {
    outcomeY.current = null;
    revealed.current = null;
  }
  const sideLabel = (s2: OrderSide) => (limit || stopped ? `Выставить: ${s2 === 'BUY' ? 'покупка' : 'продажа'} ${baseAsset}` : `${s2 === 'BUY' ? 'Купить' : 'Продать'} ${baseAsset}`);
  const phoneOrder = (
    <BlackSheet style={styles.orderSheet}>
      <Segmented
        options={typeOptions}
        value={typeValue}
        onChange={pickType}
        accessibilityLabel="Тип заявки"
      />
      {stopKinds}
      <View style={styles.fields}>
        {stopped ? (
          <InlineField
            label="Стоп"
            unit={quoteAsset}
            accessibilityLabel={`Стоп, ${quoteAsset}`}
            value={stopText}
            onChangeText={(text) => {
              setStopText(text);
              setResult(null);
            }}
            placeholder={price ?? '0'}
            keypad
            active={pad === 'stop'}
            onActivate={() => openPad('stop')}
            error={stopError}
            hint={stopHint}
          />
        ) : null}
        {limit ? (
          <InlineField
            label={limitLabel}
            unit={quoteAsset}
            accessibilityLabel={`${limitLabel}, ${quoteAsset}`}
            value={limitText}
            onChangeText={(text) => {
              setLimitText(text);
              setResult(null);
            }}
            placeholder={price ?? '0'}
            keypad
            active={pad === 'price'}
            onActivate={() => openPad('price')}
            error={limitError}
            hint={`Покупка — по этой цене или ниже, продажа — или выше · сейчас ${formatDecimal(price, 2, 2)}`}
          />
        ) : null}
        <InlineField
          label="Количество"
          unit={baseAsset}
          accessibilityLabel={`Количество, ${baseAsset}`}
          value={quantity}
          onChangeText={(text) => {
            setQuantity(text);
            setResult(null);
          }}
          placeholder={pair === null ? '0' : formatDecimal(pair.minQuantity)}
          keypad
          active={pad === 'qty'}
          onActivate={() => openPad('qty')}
          error={touched && check !== null && !check.ok ? check.message : null}
          hint={
            pair === null
              ? undefined
              : `Шаг ${formatDecimal(pair.quantityStep)} · минимум ${formatDecimal(pair.minQuantity)} · комиссия ${formatDecimal(fee, 4)}%${reserve !== null ? ` · резерв ${side === 'BUY' ? `${formatDecimal(reserve, 4, 2)} ${pair.quoteAsset}` : `${formatDecimal(reserve)} ${pair.baseAsset}`}` : ''}`
          }
        />
      </View>
      <View style={styles.percents} accessibilityLabel="Доля доступного баланса">
        {[0.25, 0.5, 0.75, 1].map((share) => (
          <Chip key={share} label={`${share * 100}%`} onPress={() => setPercent(share)} accessibilityLabel={`${share * 100}% доступного ${side === 'BUY' ? quoteAsset : baseAsset}`} />
        ))}
      </View>
      {balancesBlock}
      {retry ? (
        <Button label="Повторить отправку" onPress={() => pending !== null && void submit(pending)} loading={sending} />
      ) : (
        <View style={styles.sideButtons}>
          {(['SELL', 'BUY'] as const).map((s2) => (
            <Pressable
              key={s2}
              accessibilityRole="button"
              accessibilityLabel={sideLabel(s2)}
              accessibilityHint="Демо-заявка, реальные деньги не используются"
              accessibilityState={{ disabled: !live || sending, busy: sending && side === s2 }}
              disabled={!live || sending}
              onPress={() => placeSide(s2)}
              style={({ pressed }) => [styles.sideBig, s2 === 'BUY' && styles.sideBigBuy, pressed && styles.sideBigPressed, (!live || sending) && styles.dimmed]}
            >
              <Text style={[typography.bodyStrong, { color: s2 === 'BUY' ? colors.sheet : colors.negative }]}>{sending && side === s2 ? '…' : s2 === 'BUY' ? 'Купить' : 'Продать'}</Text>
            </Pressable>
          ))}
        </View>
      )}
      {!live ? <Text style={[typography.caption, styles.notice]}>Кнопки доступны, когда котировка LIVE: заявки по устаревшим ценам не принимаются.</Text> : null}
      {formError !== null ? <Text accessibilityLiveRegion="polite" style={[typography.caption, styles.formError]}>{formError}</Text> : null}
    </BlackSheet>
  );

  return (
    <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      {fullscreen}
      <ScrollView
        ref={phoneScroll}
        style={styles.flex}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        refreshControl={<RefreshControl tintColor={colors.accent} refreshing={account.refreshing} onRefresh={() => void Promise.all([account.reload(), recent.reload()])} />}
      >
        <View style={styles.header}>
          <Text accessibilityRole="header" style={[typography.title, styles.text]}>
            Торговля
          </Text>
          <DemoBadge />
        </View>
        {pairPicker}
        {viewSelector}
        {symbol !== null && terminalMode === 'pro' ? (
          <View style={styles.phoneChart}>
            <CandleChart symbol={symbol} orderLines={orderLines} height={260} phoneTools onFullscreen={() => setFullChart(true)} />
          </View>
        ) : symbol !== null ? (
          <Button compact label="График на весь экран" variant="secondary" onPress={() => setFullChart(true)} />
        ) : null}
        <View
          style={styles.stack}
          onLayout={(e) => {
            stackY.current = e.nativeEvent.layout.y;
          }}
        >
          {phoneOrder}
          {priceSheet}
        </View>
        {/* The outcome of a press (the result or the error) scrolls into view the moment it appears — once. */}
        {outcomeKey !== null ? (
          <View
            key={outcomeKey}
            onLayout={(e) => {
              outcomeY.current = e.nativeEvent.layout.y;
              revealOutcome();
            }}
          >
          {sendError !== null ? (
            <View style={styles.gap}>
              <Banner
                tone="error"
                title="Заявка не отправлена"
                message={sendError}
                action={onExplainError !== undefined ? { label: 'Что это значит?', onPress: () => onExplainError(`Что значит ошибка при демо-заявке: «${sendError}»?`) } : undefined}
              />
            </View>
          ) : null}
          {resultCard}
          </View>
        ) : null}

        {pairOpenOrders.length > 0 ? (
          <>
            <SectionLabel>{`Открытые заявки · ${pairOpenOrders.length}`}</SectionLabel>
            <OpenOrdersCard orders={pairOpenOrders} onCancel={cancelOrder} confirm={settings.confirmOrders} />
          </>
        ) : null}

        <SectionLabel right={historyLink}>Последние заявки</SectionLabel>
        {recent.data !== null && recent.data.items.length > 0 ? <Card>{recentList}</Card> : recentList}
        {footnote}
      </ScrollView>
      {pad !== null ? (
        <View style={styles.padDock}>
          <Numpad
            target={pad === 'price' ? `${limitLabel}, ${quoteAsset}` : pad === 'stop' ? `Стоп, ${quoteAsset}` : `Количество, ${baseAsset}`}
            value={pad === 'price' ? limitText : pad === 'stop' ? stopText : quantity}
            placeholder={pad === 'price' || pad === 'stop' ? (price ?? '0') : pair === null ? '0' : formatDecimal(pair.minQuantity)}
            onDone={() => setPad(null)}
            onKey={(key) => {
              setResult(null);
              if (pad === 'price') setLimitText((v) => applyKey(v, key));
              else if (pad === 'stop') setStopText((v) => applyKey(v, key));
              else setQuantity((v) => applyKey(v, key));
            }}
          />
        </View>
      ) : null}
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  links: { flexDirection: 'row', alignItems: 'center', gap: spacing.lg },
  content: { padding: spacing.lg, paddingBottom: spacing.xxxl },
  terminal: { padding: spacing.md, gap: spacing.md, width: '100%', maxWidth: 1760, alignSelf: 'center' },
  terminalRow: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.md },
  mainCol: { flex: 1, minWidth: 0, gap: spacing.md },
  bookCol: { width: 292 },
  bookBelow: {},
  formCol: { width: 330, gap: spacing.md },
  pairBar: { gap: spacing.xs },
  // Under the black sheet: it slides 36 px up behind the sheet's rounded bottom (owner's reference).
  priceSheet: { marginTop: -36, paddingTop: spacing.xl + 36, zIndex: 1 },
  ink: { color: colors.textPrimary },
  inkMuted: { color: colors.textSecondary },
  sheetPrice: { color: colors.textPrimary, fontSize: 46, lineHeight: 52, fontWeight: '700', letterSpacing: -1.6 },
  sheetLive: { flexDirection: 'row', alignItems: 'center', gap: 6, borderWidth: 1.5, borderColor: colors.hairlineStrong, borderRadius: radius.pill, paddingHorizontal: spacing.sm, paddingVertical: 3 },
  sheetDot: { width: 7, height: 7, borderRadius: 4, backgroundColor: colors.accent },
  sheetLinks: { flexDirection: 'row', gap: spacing.sm, marginTop: spacing.xs },
  sheetLink: { borderWidth: 1.5, borderColor: colors.hairlineStrong, borderRadius: radius.pill, paddingHorizontal: spacing.md, paddingVertical: spacing.sm, minHeight: 36, justifyContent: 'center' },
  orderSheet: { marginTop: spacing.md, gap: spacing.md, zIndex: 2 },
  phoneChart: { marginTop: spacing.md, marginHorizontal: -spacing.lg, paddingHorizontal: spacing.md, paddingVertical: spacing.sm, backgroundColor: colors.surfaceSunken },
  stack: { marginHorizontal: -spacing.sm },
  padDock: { paddingHorizontal: spacing.sm, paddingTop: spacing.xs, paddingBottom: spacing.xs, backgroundColor: colors.background },
  fields: { gap: 0 },
  sideButtons: { flexDirection: 'row', gap: spacing.sm },
  sideBig: { flex: 1, minHeight: 52, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.surfaceElevated },
  sideBigBuy: { borderWidth: 1, borderColor: 'rgba(210, 245, 160, 0.35)' },
  sideBigPressed: { transform: [{ scale: 0.97 }] },
  pairBarRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xl, flexWrap: 'wrap' },
  pairPick: { width: 360 },
  barPrices: { flexDirection: 'row', gap: spacing.xl },
  barStats: { flex: 1, minWidth: 320 },
  barRight: { alignItems: 'flex-end', gap: spacing.xs },
  ordersHead: { flexDirection: 'row', alignItems: 'flex-end', paddingHorizontal: spacing.md, paddingTop: spacing.xs },
  ordersBody: { padding: spacing.md },
  sideToggle: { flexDirection: 'row', gap: spacing.xs, padding: 3, borderRadius: radius.pill, backgroundColor: colors.surfaceSunken, borderWidth: 1, borderColor: colors.hairlineStrong },
  sideButton: { flex: 1, minHeight: 42, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: 'transparent' },
  sideBuy: { backgroundColor: colors.positiveMuted, borderColor: 'rgba(59, 224, 161, 0.45)' },
  sideSell: { backgroundColor: colors.negativeMuted, borderColor: 'rgba(255, 95, 87, 0.45)' },
  percents: { flexDirection: 'row', gap: spacing.xs, marginTop: -spacing.sm, marginBottom: spacing.md },
  summary: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: spacing.md },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: spacing.lg },
  text: { color: colors.textPrimary },
  muted: { color: colors.textSecondary },
  between: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  inline: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  quoteCard: { marginTop: spacing.lg, gap: spacing.md },
  chartCard: { marginTop: spacing.md, paddingHorizontal: spacing.md },
  tickRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  tickArrow: { fontWeight: '700' },
  prices: { flexDirection: 'row', gap: spacing.lg },
  dimmed: { opacity: 0.4 },
  balances: { flexDirection: 'row', gap: spacing.lg, marginBottom: spacing.sm },
  stopKinds: { gap: spacing.xs },
  panelChips: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
  modeControl: { alignSelf: 'flex-end', width: 168, marginBottom: spacing.sm },
  fullChart: { flex: 1, backgroundColor: colors.background },
  fullChartContent: { padding: spacing.lg, gap: spacing.sm },
  kindChips: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
  formError: { color: colors.negative, marginTop: spacing.xs },
  formTop: { marginTop: spacing.lg },
  typeRow: { marginTop: spacing.sm },
  allButton: { position: 'absolute', right: spacing.lg, top: 38, padding: spacing.xs, borderRadius: radius.sm },
  notice: { color: colors.textTertiary, marginTop: spacing.sm },
  gap: { marginTop: spacing.md },
  result: { marginTop: spacing.lg, gap: spacing.sm },
  orderRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: spacing.sm, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  orderMain: { flex: 1, gap: spacing.xs },
  orderRight: { alignItems: 'flex-end', gap: 2 },
  footnote: { color: colors.textTertiary, marginTop: spacing.xl },
});
