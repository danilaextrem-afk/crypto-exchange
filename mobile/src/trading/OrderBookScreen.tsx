import { useEffect, useMemo, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { describeError } from '../api/client';
import type { MarketTrades, PublicLevel } from '../api/contracts';
import { api } from '../api/runtime';
import { useAuth } from '../auth/AuthProvider';
import { LoadingState } from '../components';
import { colors, numeric, radius, spacing, typography } from '../theme';
import { Banner, Card, Freshness, Segmented } from '../ui/kit';
import { decimalDifference, formatAge, formatDecimal } from './format';
import { feedLabel, useLiveBook, useNow, useRemote } from './hooks';
import { cumulativeShares } from './bookModel';
import { readable } from '../ui/layout';

type Source = 'quote' | 'source';
type Tab = 'book' | 'trades';

/**
 * Depth bars are CUMULATIVE (like on exchanges): a bar shows how much is available up to that
 * price, so «how far does 1 BTC move the price» is read from the bar lengths, not by adding sizes.
 */
function Side({ levels, side, shares }: { levels: readonly PublicLevel[]; side: 'bid' | 'ask'; shares: readonly number[] }) {
  const color = side === 'bid' ? colors.positive : colors.negative;
  const tint = side === 'bid' ? colors.positiveMuted : colors.negativeMuted;
  return (
    <View style={styles.side}>
      {levels.map((level, i) => {
        const share = shares[i] ?? 0;
        return (
          <View key={`${side}-${level.price}`} style={styles.level} accessibilityLabel={`${side === 'bid' ? 'Покупка' : 'Продажа'} ${level.price}, объём ${level.size}`}>
            <View style={[styles.depthBar, { backgroundColor: tint, width: `${Math.round(share * 100)}%` }, side === 'bid' ? styles.barRight : styles.barLeft]} />
            <Text style={[typography.mono, numeric, { color }]}>{formatDecimal(level.price, 4, 2)}</Text>
            <Text style={[typography.mono, numeric, styles.size]}>{formatDecimal(level.size, 6)}</Text>
          </View>
        );
      })}
    </View>
  );
}

/** Live order book of a pair: VeltriX prices (what demo orders execute against) or raw Bybit levels. */
const TRADES_REFRESH_MS = 3_000;

/** Public trades at the exchange, newest first. Never contains VeltriX DEMO orders. */
function TradeTape({ symbol, baseAsset }: { symbol: string; baseAsset: string }) {
  const remote = useRemote<MarketTrades>(() => api.marketTrades(symbol), [symbol]);
  const now = useNow();
  const reload = remote.reload;
  useEffect(() => {
    const timer = setInterval(() => void reload(), TRADES_REFRESH_MS);
    return () => clearInterval(timer);
  }, [reload]);
  const data = remote.data;
  if (data === null) {
    return remote.error !== null ? (
      <Banner tone="error" title="Лента сделок не загружена" message={describeError(remote.error)} action={{ label: 'Повторить', onPress: () => void remote.reload() }} />
    ) : (
      <LoadingState message="Загружаем сделки…" />
    );
  }
  const time = (ms: number) => new Date(ms).toTimeString().slice(0, 8);
  return (
    <Card style={styles.book}>
      <View style={styles.headRow}>
        <Text style={[typography.label, styles.muted, styles.tapeTime]}>Время</Text>
        <Text style={[typography.label, styles.muted, styles.tapePrice]}>Цена</Text>
        <Text style={[typography.label, styles.muted, styles.tapeSize]}>Объём {baseAsset}</Text>
      </View>
      {data.trades.map((t) => {
        const buy = t.side === 'BUY';
        return (
          <View key={t.id} style={styles.tapeRow} accessible accessibilityLabel={`${buy ? 'Покупка' : 'Продажа'} ${t.size} ${baseAsset} по ${t.price} в ${time(t.time)}`}>
            <Text style={[typography.mono, numeric, styles.muted, styles.tapeTime]}>{time(t.time)}</Text>
            <Text style={[typography.mono, numeric, styles.tapePrice, { color: buy ? colors.positive : colors.negative }]}>
              {buy ? '▲' : '▼'} {formatDecimal(t.price, 4, 2)}
            </Text>
            <Text style={[typography.mono, numeric, styles.text, styles.tapeSize]}>{formatDecimal(t.size, 6, 3)}</Text>
          </View>
        );
      })}
      <Text style={[typography.caption, styles.spread]}>
        {data.source === 'simulated' ? 'Имитация Bybit' : 'Bybit'} · сделки биржи, без спреда VeltriX · {formatAge(Math.max(0, now - data.fetchedAt))}
        {data.stale ? ' · копия' : ''}
      </Text>
    </Card>
  );
}

export function OrderBookScreen({ symbol }: { symbol: string }) {
  return (
    <ScrollView contentContainerStyle={[styles.content, readable]}>
      <OrderBookPanel symbol={symbol} />
    </ScrollView>
  );
}

/**
 * Order book + trade tape without its own scroll view: a screen on the phone, a panel next to the
 * chart in the desktop terminal (Phase 6).
 */
export function OrderBookPanel({ symbol, compact = false }: { symbol: string; compact?: boolean }) {
  const { config } = useAuth();
  const [tab, setTab] = useState<Tab>('book');
  const [depth, setDepth] = useState<'10' | '20'>('10');
  const [source, setSource] = useState<Source>('quote');
  const state = useLiveBook(symbol, Number(depth));
  const now = useNow();
  const feed = feedLabel(state);
  const book = state.book;
  const view = book === null ? null : source === 'quote' ? book.quote : book.source;
  const shares = useMemo(() => (view === null ? { bids: [], asks: [] } : cumulativeShares(view.bids, view.asks)), [view]);
  const spread = view !== null && view.asks[0] !== undefined && view.bids[0] !== undefined ? decimalDifference(view.asks[0].price, view.bids[0].price) : null;
  const pair = config?.pairs.find((p) => p.symbol === symbol);

  return (
    <View style={compact ? styles.panelCompact : styles.panel}>
      <View style={styles.between}>
        <Freshness state={feed.dot} label={feed.label} />
        <Text style={[typography.caption, styles.muted]}>{state.receivedAt === null ? '' : `обновлено ${formatAge(Math.max(0, now - state.receivedAt))}`}</Text>
      </View>
      <Segmented options={[{ value: 'book', label: 'Стакан' }, { value: 'trades', label: 'Сделки' }]} value={tab} onChange={(v) => setTab(v as Tab)} accessibilityLabel="Раздел" />
      {tab === 'trades' ? <TradeTape symbol={symbol} baseAsset={pair?.baseAsset ?? ''} /> : null}
      {tab === 'book' ? (
      <>
      <View style={styles.controls}>
        <Segmented options={[{ value: 'quote', label: 'Цены VeltriX' }, { value: 'source', label: 'Bybit' }]} value={source} onChange={(v) => setSource(v as Source)} accessibilityLabel="Источник цен" />
        <Segmented options={[{ value: '10', label: '10 уровней' }, { value: '20', label: '20 уровней' }]} value={depth} onChange={(v) => setDepth(v as '10' | '20')} accessibilityLabel="Глубина" />
      </View>
      {state.status !== 'live' && book !== null ? <Banner tone="warning" title="Стакан не обновляется" message="Показан последний полученный стакан. Торговля по нему недоступна." /> : null}
      {view === null ? (
        state.status === 'reconnecting' ? <Banner tone="error" title="Нет связи с сервером" message="Переподключаемся автоматически…" /> : <LoadingState message="Подключаемся к стакану…" />
      ) : (
        <Card style={[styles.book, state.status !== 'live' && styles.dimmed]}>
          <View style={styles.headRow}>
            <Text style={[typography.label, styles.muted]}>Покупка · объём {pair?.baseAsset ?? ''}</Text>
            <Text style={[typography.label, styles.muted]}>Продажа</Text>
          </View>
          <View style={styles.columns}>
            <Side levels={view.bids} side="bid" shares={shares.bids} />
            <Side levels={view.asks} side="ask" shares={shares.asks} />
          </View>
          <Text style={[typography.caption, styles.spread]}>Спред {source === 'quote' ? 'VeltriX' : 'Bybit'}: {spread === null ? '—' : `${formatDecimal(spread, 8)} ${pair?.quoteAsset ?? ''}`}</Text>
        </Card>
      )}
      <Text style={[typography.caption, styles.footnote]}>
        Цены VeltriX = уровни Bybit со спредом {config === null ? '—' : formatDecimal(config.spread.askPercent, 4)}%: покупка округляется вверх, продажа вниз до шага цены. Демо-заявки исполняются по этим уровням, начиная с лучшего, и в стакан биржи не попадают. Полосы — накопленный объём до этой цены.
      </Text>
      </>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  content: { padding: spacing.lg, paddingBottom: spacing.xxxl },
  panel: { gap: spacing.md },
  panelCompact: { gap: spacing.sm },
  between: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  controls: { gap: spacing.sm },
  muted: { color: colors.textSecondary },
  book: { padding: spacing.md },
  dimmed: { opacity: 0.45 },
  headRow: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: spacing.sm },
  columns: { flexDirection: 'row', gap: spacing.sm },
  side: { flex: 1, gap: 2 },
  level: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 5, paddingHorizontal: spacing.xs, borderRadius: radius.sm, overflow: 'hidden' },
  depthBar: { position: 'absolute', top: 0, bottom: 0 },
  barRight: { right: 0 },
  barLeft: { left: 0 },
  size: { color: colors.textSecondary },
  spread: { color: colors.textSecondary, textAlign: 'center', marginTop: spacing.md },
  footnote: { color: colors.textTertiary },
  text: { color: colors.textPrimary },
  tapeRow: { flexDirection: 'row', paddingVertical: 4 },
  tapeTime: { flex: 1 },
  tapePrice: { flex: 1.3, textAlign: 'right' },
  tapeSize: { flex: 1, textAlign: 'right' },
});
