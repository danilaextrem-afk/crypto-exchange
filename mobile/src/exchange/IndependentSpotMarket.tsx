import { SpotCandleChart } from './SpotCandleChart';
import { useAuth } from '../auth/AuthProvider';
import { SpotLimitForm } from './SpotLimitForm';
import { useCallback, useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { selectIndependentSpotMarket } from '../api/independentSpot';
import type { SpotTradePage, IndependentSpotBook, IndependentSpotLevel, IndependentSpotMarket as Market } from '../api/independentSpot';
import { api } from '../api/runtime';
import { backend } from '../api/config';
import { subscribeSpotMarket } from '../api/spotMarketStream';
import type { SpotStreamState } from '../api/spotMarketStream';
import { Button, LoadingState } from '../components';
import { colors, radius, sizes, spacing, typography } from '../theme';
import { Card, Pill, SectionLabel } from '../ui/kit';
import { tapHaptic } from '../ui/motion';
import { formatTime } from '../utils/format';

type Load<T> = { kind: 'loading' } | { kind: 'error' } | { kind: 'ready'; value: T };

export function IndependentSpotMarket({ selectedSymbol, onSelectMarket, onRefresh, onCommitted, onHistoryChanged }: {
  selectedSymbol?: string;
  onSelectMarket: (symbol: string) => void;
  onCommitted: () => void;
  onHistoryChanged: () => void;
  onRefresh: () => void;
}) {
  const { state } = useAuth();
  const [markets, setMarkets] = useState<Load<Market[]>>({ kind: 'loading' });
  const [dataVersion, setDataVersion] = useState(0);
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
        <SectionLabel>Собственный рынок</SectionLabel>
        <Pill label="Тестовая среда" tone="warning" />
      </View>
      <Text style={styles.body}>Стакан VeltriX. Только тестовые активы, без реальных средств.</Text>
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
              accessibilityState={{ selected: active }} accessibilityLabel={pairName(row)}
              onPress={() => { if (!active) { tapHaptic(); onSelectMarket(row.symbol); } }}
              style={({ pressed }) => [styles.pair, active && styles.pairActive, pressed && styles.pairPressed]}>
              <Text style={[styles.pairText, active && styles.pairTextActive]}>{pairName(row)}</Text>
            </Pressable>;
          })}
        </View>
      ) : null}
      {selected ? <OrderBook key={`book:${selected.symbol}:${dataVersion}`} market={selected} onHistoryChanged={refreshHistory} /> : null}
      {selected ? <RecentTrades key={`trades:${selected.symbol}`} market={selected} refreshVersion={dataVersion + historyVersion} /> : null}
      {selected && state.status === 'signedIn' && api.sandboxOrderEntryEnabled ? (
        <SpotLimitForm key={JSON.stringify([state.user.id, selected.symbol])} owner={state.user.id} market={selected} onCommitted={() => { setDataVersion((value) => value + 1); onCommitted(); }} />
      ) : null}
      {selected ? <SpotCandleChart key={`candles:${selected.symbol}`} market={selected} refreshVersion={dataVersion + historyVersion} /> : null}
      <Button label="Обновить рынок VeltriX" variant="secondary" onPress={onRefresh} />
    </Card>
  );
}

function pairName(market: Market): string {
  return `${market.base}/${market.quote}`;
}

function OrderBook({ market, onHistoryChanged }: { market: Market; onHistoryChanged: () => void }) {
  const [book, setBook] = useState<Load<IndependentSpotBook>>({ kind: 'loading' });
  const [stream, setStream] = useState<SpotStreamState | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let stopStream: (() => void) | undefined;
    let historyTimer: ReturnType<typeof setTimeout> | undefined;
    void api.independentSpotBook(market.symbol, controller.signal).then(
      (value) => {
        if (controller.signal.aborted) return;
        setBook({ kind: 'ready', value });
        if (backend) stopStream = subscribeSpotMarket({
          url: backend.wsUrl, symbol: market.symbol,
          onState: (value) => { if (!controller.signal.aborted) setStream(value); },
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
    return () => {
      controller.abort();
      stopStream?.();
      if (historyTimer !== undefined) clearTimeout(historyTimer);
    };
  }, [market.symbol, onHistoryChanged]);
  const displayed = stream?.status === 'live' ? stream.book
    : (!stream || stream.status === 'connecting') && book.kind === 'ready' ? book.value : null;

  return (
    <View style={styles.card}>
      <Text accessibilityRole="header" style={styles.title}>{pairName(market)} · Стакан заявок</Text>
      {book.kind === 'loading' ? <LoadingState message="Загружаем стакан VeltriX…" /> : null}
      {book.kind === 'error' ? (
        <Text accessibilityLiveRegion="polite" style={styles.body}>Не удалось получить стакан VeltriX.</Text>
      ) : null}
      {stream?.status === 'reconnecting' ? <Text accessibilityLiveRegion="polite" style={styles.body}>Связь потеряна. Восстанавливаем стакан…</Text> : null}
      {stream?.status === 'unavailable' ? <Text accessibilityLiveRegion="polite" style={styles.body}>Поток VeltriX недоступен. Обновите рынок.</Text> : null}
      {displayed ? (
        <View style={styles.card} testID="independent-spot-book" accessibilityLiveRegion="polite">
          <Pill label={stream?.status === 'live' ? 'Поток подключён' : 'Снимок · подключение'} tone={stream?.status === 'live' ? 'accent' : 'neutral'} />
          <Text style={styles.body}>Снимок на {formatTime(new Date(displayed.serverTime))}</Text>
          {displayed.bids.length === 0 && displayed.asks.length === 0 ? (
            <Text style={styles.body}>В стакане пока нет заявок.</Text>
          ) : <>
            <Side label="Продажа" asset={market.base} quote={market.quote} levels={displayed.asks} />
            <Side label="Покупка" asset={market.base} quote={market.quote} levels={displayed.bids} />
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

function Side({ label, asset, quote, levels }: {
  label: string;
  asset: string;
  quote: string;
  levels: readonly IndependentSpotLevel[];
}) {
  return (
    <View style={styles.side}>
      <SectionLabel>{label}</SectionLabel>
      {levels.length === 0 ? <Text style={styles.body}>Нет заявок</Text> : (
        <>
          <View style={styles.row}>
            <Text style={styles.column}>Цена · {quote}</Text>
            <Text style={[styles.column, styles.right]}>Объём · {asset}</Text>
          </View>
          {levels.slice(0, 5).map((level, index) => (
            <View style={styles.row} key={`${level.price}-${index}`}>
              <Text style={[styles.column, styles.value]} selectable>{level.price}</Text>
              <Text style={[styles.column, styles.value, styles.right]} selectable>{level.quantity}</Text>
            </View>
          ))}
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { gap: spacing.sm },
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
  column: { ...typography.caption, color: colors.textSecondary, flex: 1 },
  right: { textAlign: 'right' },
  body: { ...typography.body, color: colors.textSecondary },
  title: { ...typography.bodyStrong, color: colors.textPrimary },
  value: { ...typography.bodyStrong, color: colors.textPrimary, fontVariant: ['tabular-nums'] },
});
