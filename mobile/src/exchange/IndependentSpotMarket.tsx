import { SpotCandleChart } from './SpotCandleChart';
import { useAuth } from '../auth/AuthProvider';
import { SpotLimitForm } from './SpotLimitForm';
import { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import type { SpotExecution, IndependentSpotBook, IndependentSpotLevel, IndependentSpotMarket as Market } from '../api/independentSpot';
import { api } from '../api/runtime';
import { Button, LoadingState } from '../components';
import { colors, spacing, typography } from '../theme';
import { Card, ListRow, Pill, SectionLabel } from '../ui/kit';
import { formatTime } from '../utils/format';

type Load<T> = { kind: 'loading' } | { kind: 'error' } | { kind: 'ready'; value: T };

export function IndependentSpotMarket({ initialSymbol, onRefresh, onCommitted, allowPlacement }: {
  initialSymbol?: string;
  allowPlacement: boolean;
  onCommitted: () => void;
  onRefresh: () => void;
}) {
  const { state } = useAuth();
  const [markets, setMarkets] = useState<Load<Market[]>>({ kind: 'loading' });
  const [selectedSymbol, setSelectedSymbol] = useState<string | undefined>();
  const [marketRevision, setMarketRevision] = useState(0);
  const selected = markets.kind === 'ready'
    ? markets.value.find((row) => row.symbol === (selectedSymbol ?? initialSymbol)) ?? markets.value[0]
    : undefined;

  useEffect(() => {
    const controller = new AbortController();
    void api.independentSpotMarkets(controller.signal).then(
      (value) => { if (!controller.signal.aborted) setMarkets({ kind: 'ready', value }); },
      () => { if (!controller.signal.aborted) setMarkets({ kind: 'error' }); },
    );
    return () => controller.abort();
  }, []);

  function handleOrderCommitted() {
    setMarketRevision((revision) => revision + 1);
    onCommitted();
  }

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
      {markets.kind === 'ready' && !selected ? <Text style={styles.body}>Торговых пар пока нет.</Text> : null}
      {markets.kind === 'ready' && markets.value.length > 1 ? markets.value.map((row) => (
        <ListRow key={row.symbol} title={pairName(row)} subtitle={selected?.symbol === row.symbol ? 'Выбрана' : undefined}
          onPress={() => setSelectedSymbol(row.symbol)} />
      )) : null}
      {selected ? <OrderBook key={`book:${selected.symbol}:${marketRevision}`} market={selected} /> : null}
      {selected ? <RecentTrades key={`trades:${selected.symbol}:${marketRevision}`} market={selected} /> : null}
      {allowPlacement && selected && state.status === 'signedIn' && api.sandboxOrderEntryEnabled ? (
        <SpotLimitForm key={state.user.id + selected.symbol} owner={state.user.id} market={selected} onCommitted={handleOrderCommitted} />
      ) : null}
      {selected ? <SpotCandleChart key={`candles:${selected.symbol}:${marketRevision}`} market={selected} /> : null}
      <Button label="Обновить рынок VeltriX" variant="secondary" onPress={onRefresh} />
    </Card>
  );
}

function pairName(market: Market): string {
  return `${market.base}/${market.quote}`;
}

function OrderBook({ market }: { market: Market }) {
  const [book, setBook] = useState<Load<IndependentSpotBook>>({ kind: 'loading' });

  useEffect(() => {
    const controller = new AbortController();
    void api.independentSpotBook(market.symbol, controller.signal).then(
      (value) => { if (!controller.signal.aborted) setBook({ kind: 'ready', value }); },
      () => { if (!controller.signal.aborted) setBook({ kind: 'error' }); },
    );
    return () => controller.abort();
  }, [market.symbol]);

  return (
    <View style={styles.card}>
      <Text accessibilityRole="header" style={styles.title}>{pairName(market)} · Стакан заявок</Text>
      {book.kind === 'loading' ? <LoadingState message="Загружаем стакан VeltriX…" /> : null}
      {book.kind === 'error' ? (
        <Text accessibilityLiveRegion="polite" style={styles.body}>Не удалось получить стакан VeltriX.</Text>
      ) : null}
      {book.kind === 'ready' ? (
        <View style={styles.card} testID="independent-spot-book" accessibilityLiveRegion="polite">
          <Text style={styles.body}>Снимок на {formatTime(new Date(book.value.serverTime))}</Text>
          {book.value.bids.length === 0 && book.value.asks.length === 0 ? (
            <Text style={styles.body}>В стакане пока нет заявок.</Text>
          ) : <>
            <Side label="Продажа" asset={market.base} quote={market.quote} levels={book.value.asks} />
            <Side label="Покупка" asset={market.base} quote={market.quote} levels={book.value.bids} />
          </>}
        </View>
      ) : null}
    </View>
  );
}

function RecentTrades({ market }: { market: Market }) {
  const [trades, setTrades] = useState<Load<SpotExecution[]>>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void api.independentSpotTrades(market.symbol, controller.signal).then(
      (value) => { if (!controller.signal.aborted) setTrades({ kind: 'ready', value }); },
      () => { if (!controller.signal.aborted) setTrades({ kind: 'error' }); },
    );
    return () => controller.abort();
  }, [market.symbol, attempt]);

  return (
    <View style={styles.side} testID="spot-recent-trades">
      <Text accessibilityRole="header" style={styles.title}>Последние сделки · {pairName(market)}</Text>
      {trades.kind === 'loading' && <LoadingState message="Загружаем сделки…" />}
      {trades.kind === 'error' && <>
        <Text accessibilityRole="alert" style={styles.body}>Не удалось загрузить сделки.</Text>
        <Button label="Повторить загрузку сделок" variant="secondary" onPress={() => {
          setTrades({ kind: 'loading' });
          setAttempt(n => n + 1);
        }} />
      </>}
      {trades.kind === 'ready' && trades.value.length === 0 &&
        <Text accessibilityLiveRegion="polite" style={styles.body}>По этой паре пока нет сделок.</Text>}
      {trades.kind === 'ready' && trades.value.map(trade => {
        const side = trade.takerSide === 'BUY' ? 'Покупка' : 'Продажа';
        const time = formatTime(new Date(trade.executedAt));
        return (
          <View key={trade.id} accessible accessibilityLabel={`${time}, ${side}, цена ${trade.price} ${market.quote}, объём ${trade.quantity} ${market.base}`} style={styles.head}>
            <View>
              <Text style={styles.title}>{side}</Text>
              <Text style={styles.body}>{time}</Text>
            </View>
            <View style={{ flexShrink: 1 }}>
              <Text style={[styles.value, styles.right]}>{trade.price} {market.quote}</Text>
              <Text style={[styles.body, styles.right]}>{trade.quantity} {market.base}</Text>
            </View>
          </View>
        );
      })}
    </View>
  );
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
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: spacing.xs },
  side: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border, paddingTop: spacing.sm, gap: spacing.xs },
  row: { flexDirection: 'row', gap: spacing.sm },
  column: { ...typography.caption, color: colors.textSecondary, flex: 1 },
  right: { textAlign: 'right' },
  body: { ...typography.body, color: colors.textSecondary },
  title: { ...typography.bodyStrong, color: colors.textPrimary },
  value: { ...typography.bodyStrong, color: colors.textPrimary, fontVariant: ['tabular-nums'] },
});
