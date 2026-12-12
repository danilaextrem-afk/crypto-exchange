import { SpotCandleChart } from './SpotCandleChart';
import { useAuth } from '../auth/AuthProvider';
import { SpotLimitForm } from './SpotLimitForm';
import { useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Pressable, StyleSheet, Text, View } from 'react-native';

import { selectIndependentSpotMarket } from '../api/independentSpot';
import type { SpotTradePage, IndependentSpotBook, IndependentSpotMarket as Market } from '../api/independentSpot';
import { api } from '../api/runtime';
import { spotDepthView, SPOT_DEPTH_OPTIONS } from '../api/spotDepth';
import type { SpotDepth, SpotDepthRow } from '../api/spotDepth';
import { backend } from '../api/config';
import { subscribeSpotMarket } from '../api/spotMarketStream';
import type { SpotStreamState } from '../api/spotMarketStream';
import { Button, LoadingState } from '../components';
import { colors, radius, sizes, spacing, typography } from '../theme';
import { Card, Pill, SectionLabel } from '../ui/kit';
import { useLayout } from '../ui/layout';
import { tapHaptic } from '../ui/motion';
import { formatTime } from '../utils/format';

type Load<T> = { kind: 'loading' } | { kind: 'error' } | { kind: 'ready'; value: T };

export function IndependentSpotMarket({ selectedSymbol, onSelectMarket, onRefresh, onCommitted, onHistoryChanged, allowPlacement }: {
  selectedSymbol?: string;
  allowPlacement: boolean;
  onSelectMarket: (symbol: string) => void;
  onCommitted: () => void;
  onHistoryChanged: () => void;
  onRefresh: () => void;
}) {
  const { state } = useAuth();
  const { desktop } = useLayout();
  const [markets, setMarkets] = useState<Load<Market[]>>({ kind: 'loading' });
  const [dataVersion, setDataVersion] = useState(0);
  const [depth, setDepth] = useState<SpotDepth>(5);
  const [historyVersion, setHistoryVersion] = useState(0);
  const refreshHistory = useCallback(() => { setHistoryVersion(value => value + 1); onHistoryChanged(); }, [onHistoryChanged]);
  const selected = markets.kind === 'ready'
    ? selectIndependentSpotMarket(markets.value, selectedSymbol)
    : undefined;

  useEffect(() => {
    if (selected && selected.symbol !== selectedSymbol) onSelectMarket(selected.symbol);
  }, [selected, selectedSymbol, onSelectMarket]);

  useEffect(() => {
    const controller = new AbortController();
    void api.independentSpotMarkets(controller.signal).then(
      (value) => { if (!controller.signal.aborted) setMarkets({ kind: 'ready', value }); },
      () => { if (!controller.signal.aborted) setMarkets({ kind: 'error' }); },
    );
    return () => controller.abort();
  }, []);

  return (
    <Card style={styles.card}>
      <View style={styles.head}>
        <View style={styles.marketTitle}>
          <SectionLabel>СПОТ VELTRIX</SectionLabel>
          <Text accessibilityRole="header" style={styles.pairTitle}>{selected ? pairName(selected) : 'Торговый терминал'}</Text>
        </View>
        <Pill label="Тестовая среда" tone="warning" />
      </View>
      <Text style={styles.body}>Заявки и сделки учитываются в тестовых активах.</Text>
      {markets.kind === 'loading' ? <LoadingState message="Загружаем торговые пары…" /> : null}
      {markets.kind === 'error' ? (
        <Text accessibilityLiveRegion="polite" style={styles.body}>Не удалось загрузить торговые пары VeltriX.</Text>
      ) : null}
      {markets.kind === 'ready' && markets.value.length === 0 ? <Text style={styles.body}>Торговых пар пока нет.</Text> : null}
      {markets.kind === 'ready' && markets.value.length > 0 && !selected ? (
        <Text accessibilityLiveRegion="polite" style={styles.body}>Выбранная пара недоступна. Выберите другую торговую пару.</Text>
      ) : null}
      {markets.kind === 'ready' && (markets.value.length > 1 || (markets.value.length === 1 && !selected)) ? (
        <View style={styles.picker} accessibilityRole="tablist" accessibilityLabel="Торговые пары VeltriX" testID="independent-spot-pairs">
          {markets.value.map((row) => {
            const active = selected?.symbol === row.symbol;
            return <Pressable key={row.symbol} testID={`spot-pair-${row.symbol}`} accessibilityRole="tab"
              aria-selected={active} accessibilityState={{ selected: active }} accessibilityLabel={pairName(row)}
              onPress={() => { if (!active) { tapHaptic(); onSelectMarket(row.symbol); } }}
              style={({ pressed }) => [styles.pair, active && styles.pairActive, pressed && styles.pairPressed]}>
              <Text style={[styles.pairText, active && styles.pairTextActive]}>{pairName(row)}</Text>
            </Pressable>;
          })}
        </View>
      ) : null}
      {selected ? (
        <View testID="independent-spot-terminal" style={[styles.terminal, desktop && styles.terminalWide]}>
          <View style={[styles.module, desktop && styles.chartWide]}>
            <SpotCandleChart key={selected.symbol} market={selected} refreshVersion={dataVersion + historyVersion} />
          </View>
          <View style={[styles.activity, desktop && styles.activityWide]}>
            {allowPlacement && state.status === 'signedIn' && api.sandboxOrderEntryEnabled ? (
              <View style={styles.module}>
                <SpotLimitForm key={JSON.stringify([state.user.id, selected.symbol])} owner={state.user.id} market={selected}
                  onCommitted={() => { setDataVersion(value => value + 1); onCommitted(); }} />
              </View>
            ) : null}
            <View style={styles.module}>
              <OrderBook key={`${selected.symbol}:${dataVersion}`} market={selected} onHistoryChanged={refreshHistory} depth={depth} onDepthChange={setDepth} />
            </View>
            <View style={styles.module}>
              <RecentTrades key={selected.symbol} market={selected} refreshVersion={dataVersion + historyVersion} />
            </View>
          </View>
        </View>
      ) : null}
      <Button label="Обновить рынок VeltriX" variant="secondary" onPress={onRefresh} />
    </Card>
  );
}

function pairName(market: Market): string {
  return `${market.base}/${market.quote}`;
}

function OrderBook({ market, onHistoryChanged, depth, onDepthChange }: {
  market: Market; onHistoryChanged: () => void; depth: SpotDepth; onDepthChange: (value: SpotDepth) => void;
}) {
  const [book, setBook] = useState<Load<IndependentSpotBook>>({ kind: 'loading' });
  const [stream, setStream] = useState<SpotStreamState | null>(null);
  const retryBook = useRef<(() => void) | null>(null);

  useFocusEffect(useCallback(() => {
    let stop: (() => void) | undefined;
    const start = () => {
      if (stop) return;
      setBook({ kind: 'loading' });
      setStream(null);
      const controller = new AbortController();
      let stopStream: (() => void) | undefined;
      let historyTimer: ReturnType<typeof setTimeout> | undefined;
      let frame: number | undefined;
      let latest: SpotStreamState;
      stop = () => {
        controller.abort();
        stopStream?.();
        if (historyTimer !== undefined) clearTimeout(historyTimer);
        if (frame !== undefined) cancelAnimationFrame(frame);
      };
      void api.independentSpotBook(market.symbol, controller.signal).then(
        (value) => {
          if (controller.signal.aborted) return;
          setBook({ kind: 'ready', value });
          if (backend) stopStream = subscribeSpotMarket({
            url: backend.wsUrl, symbol: market.symbol,
            onState: (next) => {
              if (controller.signal.aborted) return;
              if (next.status !== 'live') {
                if (frame !== undefined) cancelAnimationFrame(frame);
                frame = undefined;
                setStream(next);
                return;
              }
              latest = next;
              frame ??= requestAnimationFrame(() => { frame = undefined; setStream(latest); });
            },
            onHistoryChanged: () => {
              if (historyTimer !== undefined) return;
              historyTimer = setTimeout(() => {
                historyTimer = undefined;
                if (!controller.signal.aborted) onHistoryChanged();
              }, 750);
            },
          });
        },
        () => { if (!controller.signal.aborted) setBook({ kind: 'error' }); },
      );
    };
    const pause = () => { stop?.(); stop = undefined; };
    if (AppState.currentState === 'active' || AppState.currentState == null) start();
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active') start();
      else pause();
    });
    retryBook.current = () => { pause(); start(); };
    return () => { subscription.remove(); retryBook.current = null; pause(); };
  }, [market.symbol, onHistoryChanged]));
  const displayed = stream?.status === 'live' ? stream.book
    : (!stream || stream.status === 'connecting') && book.kind === 'ready' ? book.value : null;
  const metrics = displayed ? spotDepthView(displayed, depth) : null;

  return (
    <View style={styles.card}>
      <Text accessibilityRole="header" style={styles.title}>{pairName(market)} · Стакан заявок</Text>
      {book.kind === 'loading' ? <LoadingState message="Загружаем стакан VeltriX…" /> : null}
      {book.kind === 'error' ? (
        <Text accessibilityLiveRegion="polite" style={styles.body}>Не удалось получить стакан VeltriX.</Text>
      ) : null}
      {stream?.status === 'reconnecting' ? <Text accessibilityLiveRegion="polite" style={styles.body}>Связь потеряна. Восстанавливаем стакан…</Text> : null}
      {stream?.status === 'unavailable' ? <Text accessibilityLiveRegion="polite" style={styles.body}>Поток VeltriX недоступен.</Text> : null}
      {book.kind === 'error' || stream?.status === 'unavailable' ? (
        <Button label="Повторить подключение стакана" variant="secondary" onPress={() => retryBook.current?.()} />
      ) : null}
      {displayed && metrics ? (
        <View style={styles.card} testID="independent-spot-book">
          <View style={styles.head}>
            <Pill label={stream?.status === 'live' ? 'Поток подключён' : 'Снимок · подключение'} tone={stream?.status === 'live' ? 'accent' : 'neutral'} />
            <Text style={styles.body}>Снимок на {formatTime(new Date(displayed.serverTime))}</Text>
          </View>
          <View style={styles.picker} accessibilityRole="tablist" accessibilityLabel="Глубина стакана">
            {SPOT_DEPTH_OPTIONS.map(value => <Pressable key={value} testID={'spot-depth-' + value}
              accessibilityRole="tab" aria-selected={value === depth} accessibilityState={{ selected: value === depth }} accessibilityLabel={value + ' уровней'}
              onPress={() => { if (value !== depth) { tapHaptic(); onDepthChange(value); } }}
              style={({ pressed }) => [styles.pair, value === depth && styles.pairActive, pressed && styles.pairPressed]}>
              <Text style={[styles.pairText, value === depth && styles.pairTextActive]}>{value}</Text>
            </Pressable>)}
          </View>
          {displayed.bids.length === 0 && displayed.asks.length === 0 ? (
            <Text style={styles.body}>В стакане пока нет заявок.</Text>
          ) : <>
            <Side label="Продажа" asset={market.base} quote={market.quote} levels={metrics.asks} total={metrics.askTotal}
              available={metrics.askLevels} side="SELL" />
            <View style={styles.spread} testID="spot-depth-spread">
              <Text style={styles.title}>Спред: {metrics.spread ? metrics.spread.absolute + ' ' + market.quote : '—'}</Text>
              <Text style={styles.body}>{metrics.spread ? metrics.spread.percent + '% от средней цены' : 'Недостаточно заявок с обеих сторон'}</Text>
            </View>
            <Side label="Покупка" asset={market.base} quote={market.quote} levels={metrics.bids} total={metrics.bidTotal}
              available={metrics.bidLevels} side="BUY" />
            <Text style={styles.body}>Накопленный объём от лучшей цены. Полосы сравнивают объём видимых уровней обеих сторон.</Text>
          </>}
        </View>
      ) : null}
    </View>
  );
}

const TRADE_PAGE_SIZE = 10;

function RecentTrades({ market, refreshVersion }: { market: Market; refreshVersion: number }) {
  const [cursor, setCursor] = useState<string | null>(null);
  return <View style={styles.side} testID="spot-recent-trades">
    <Text accessibilityRole="header" style={styles.title}>{cursor ? 'История сделок' : 'Последние сделки'} · {pairName(market)}</Text>
    {cursor !== null && <Button label="К последним сделкам" variant="secondary" onPress={() => setCursor(null)} />}
    <TradePage key={cursor ?? 'latest'} market={market} cursor={cursor}
      refreshVersion={cursor === null ? refreshVersion : 0} onOlder={setCursor} />
  </View>;
}

function TradePage({ market, cursor, refreshVersion, onOlder }: {
  market: Market; cursor: string | null; refreshVersion: number; onOlder: (cursor: string) => void;
}) {
  const [trades, setTrades] = useState<Load<SpotTradePage>>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    setRefreshing(true);
    void api.independentSpotTrades(market.symbol, TRADE_PAGE_SIZE, cursor, controller.signal).then(
      (value) => { if (!controller.signal.aborted) { setTrades({ kind: 'ready', value }); setRefreshing(false); } },
      () => { if (!controller.signal.aborted) { setTrades({ kind: 'error' }); setRefreshing(false); } },
    );
    return () => controller.abort();
  }, [market.symbol, cursor, attempt, refreshVersion]);

  return <>
      {trades.kind === 'loading' && <LoadingState message="Загружаем сделки…" />}
      {trades.kind === 'error' && <>
        <Text accessibilityRole="alert" style={styles.body}>Не удалось загрузить сделки.</Text>
        <Button label="Повторить загрузку сделок" variant="secondary" onPress={() => {
          setTrades({ kind: 'loading' });
          setAttempt(n => n + 1);
        }} />
      </>}
      {trades.kind === 'ready' && refreshing && <Text style={styles.body}>Обновляем сделки…</Text>}
      {trades.kind === 'ready' && trades.value.items.length === 0 &&
        <Text accessibilityLiveRegion="polite" style={styles.body}>{cursor ? 'Более ранних сделок нет.' : 'По этой паре пока нет сделок.'}</Text>}
      {trades.kind === 'ready' && trades.value.items.map(trade => {
        const side = trade.takerSide === 'BUY' ? 'Покупка' : 'Продажа';
        const time = new Date(trade.executedAt).toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
        return (
          <View key={trade.id} accessible accessibilityLabel={`${time}, ${side}, цена ${trade.price} ${market.quote}, объём ${trade.quantity} ${market.base}`} style={styles.head}>
            <View>
              <Text style={[styles.title, { color: trade.takerSide === 'BUY' ? colors.positive : colors.negative }]}>{side}</Text>
              <Text style={styles.body}>{time}</Text>
            </View>
            <View style={{ flexShrink: 1 }}>
              <Text style={[styles.value, styles.right]}>{trade.price} {market.quote}</Text>
              <Text style={[styles.body, styles.right]}>{trade.quantity} {market.base}</Text>
            </View>
          </View>
        );
      })}
      {trades.kind === 'ready' && trades.value.nextCursor !== null && (
        <Button label="Более ранние сделки" variant="secondary" onPress={() => {
          if (trades.value.nextCursor !== null) onOlder(trades.value.nextCursor);
        }} />
      )}
  </>;
}

function Side({ label, asset, quote, levels, total, available, side }: {
  label: string; asset: string; quote: string; levels: readonly SpotDepthRow[];
  total: string; available: number; side: 'BUY' | 'SELL';
}) {
  const color = side === 'BUY' ? colors.positive : colors.negative;
  const fill = side === 'BUY' ? colors.positiveMuted : colors.negativeMuted;
  return (
    <View style={styles.side} testID={'spot-depth-side-' + side}>
      <SectionLabel>{label}</SectionLabel>
      {levels.length === 0 ? <Text style={styles.body}>Нет заявок</Text> : (
        <>
          <View style={styles.row}>
            <Text style={styles.column}>Цена · {quote}</Text>
            <Text style={[styles.column, styles.right]}>Объём · {asset}</Text>
            <Text style={[styles.column, styles.right]}>Накоплено</Text>
          </View>
          {levels.map(level => (
            <View style={[styles.row, styles.depthRow]} key={level.price} accessible
              accessibilityLabel={`Цена ${level.price} ${quote}, объём ${level.quantity} ${asset}, накоплено ${level.cumulative} ${asset}`}>
              <View pointerEvents="none" style={[styles.depthBar, { width: `${level.widthPercent}%`, backgroundColor: fill }]} />
              <Text style={[styles.column, styles.value, { color }]} selectable>{level.price}</Text>
              <Text style={[styles.column, styles.value, styles.right]} selectable>{level.quantity}</Text>
              <Text style={[styles.column, styles.body, styles.right]} selectable>{level.cumulative} {asset}</Text>
            </View>
          ))}
          <Text style={styles.body}>Видимый объём: {total} {asset} · {levels.length} из {available} уровней</Text>
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { gap: spacing.sm },
  marketTitle: { gap: spacing.xs, flexShrink: 1 },
  pairTitle: { ...typography.title, color: colors.textPrimary },
  terminal: { gap: spacing.md },
  terminalWide: { flexDirection: 'row', alignItems: 'flex-start' },
  module: { minWidth: 0, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border,
    borderRadius: radius.md, padding: spacing.md, backgroundColor: colors.surfaceSunken },
  chartWide: { flex: 3 },
  activity: { gap: spacing.sm, minWidth: 0 },
  activityWide: { flex: 2 },
  picker: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
  pair: { minHeight: sizes.touchTarget, justifyContent: 'center', paddingHorizontal: spacing.md,
    borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surfaceSunken },
  pairActive: { borderColor: colors.accent, backgroundColor: colors.accentMuted },
  pairPressed: { opacity: 0.8 },
  pairText: { ...typography.bodyStrong, color: colors.textSecondary },
  pairTextActive: { color: colors.accent },
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: spacing.xs },
  side: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border, paddingTop: spacing.sm, gap: spacing.xs },
  row: { flexDirection: 'row', gap: spacing.sm },
  depthRow: { position: 'relative', overflow: 'hidden', minHeight: 28, alignItems: 'center' },
  depthBar: { position: 'absolute', right: 0, top: 0, bottom: 0 },
  spread: { padding: spacing.sm, backgroundColor: colors.surfaceSunken, borderRadius: radius.md, gap: spacing.xs },
  column: { ...typography.caption, color: colors.textSecondary, flex: 1 },
  right: { textAlign: 'right' },
  body: { ...typography.body, color: colors.textSecondary },
  title: { ...typography.bodyStrong, color: colors.textPrimary },
  value: { ...typography.bodyStrong, color: colors.textPrimary, fontVariant: ['tabular-nums'] },
});
