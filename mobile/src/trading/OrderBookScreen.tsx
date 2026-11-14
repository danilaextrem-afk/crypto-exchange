import { useEffect, useMemo, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { describeError } from '../api/client';
import type { MarketTrades, PublicLevel } from '../api/contracts';
import { api } from '../api/runtime';
import { useAuth } from '../auth/AuthProvider';
import { LoadingState } from '../components';
import { colors, numeric, radius, spacing, typography } from '../theme';
import { Banner, Card, Chip, Freshness, Segmented, Tabs } from '../ui/kit';
import { decimalDifference, formatAge, formatDecimal } from './format';
import { PriceSources } from './PriceSources';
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
export function TradeTape({ symbol, baseAsset, dense = false, limit }: { symbol: string; baseAsset: string; dense?: boolean; limit?: number }) {
  const remote = useRemote<MarketTrades>(() => api.marketTrades(symbol), [symbol], symbol);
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
  const trades = limit === undefined ? data.trades : data.trades.slice(0, limit);
  const Wrap = dense ? View : Card;
  return (
    <Wrap style={dense ? styles.denseWrap : styles.book}>
      <View style={styles.headRow}>
        <Text style={[typography.label, styles.muted, styles.tapeTime]}>Время</Text>
        <Text style={[typography.label, styles.muted, styles.tapePrice]}>Цена</Text>
        <Text style={[typography.label, styles.muted, styles.tapeSize]}>Объём {baseAsset}</Text>
      </View>
      {trades.map((t) => {
        const buy = t.side === 'BUY';
        return (
          <View key={t.id} style={[styles.tapeRow, dense && styles.denseRow]} accessible accessibilityLabel={`${buy ? 'Покупка' : 'Продажа'} ${t.size} ${baseAsset} по ${t.price} в ${time(t.time)}`}>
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
    </Wrap>
  );
}

/**
 * Order book of the desktop terminal, in the exchange layout: asks on top (best ask lowest),
 * the spread and mid price in the middle, bids below; the cumulative depth bar behind each level.
 * Under it — the public trade tape. Prices are VeltriX quotes (what demo orders execute against)
 * or raw Bybit levels; the switch says which.
 */
export function TerminalBook({ symbol, rows = 11 }: { symbol: string; rows?: number }) {
  const { config } = useAuth();
  const [tab, setTab] = useState<Tab>('book');
  const [source, setSource] = useState<Source>('quote');
  const state = useLiveBook(symbol, 20);
  const feed = feedLabel(state);
  const book = state.book;
  const view = book === null ? null : source === 'quote' ? book.quote : book.source;
  const asks = useMemo(() => (view === null ? [] : view.asks.slice(0, rows)), [view, rows]);
  const bids = useMemo(() => (view === null ? [] : view.bids.slice(0, rows)), [view, rows]);
  const shares = useMemo(() => cumulativeShares(bids, asks), [bids, asks]);
  const pair = config?.pairs.find((p) => p.symbol === symbol);
  const bestAsk = asks[0]?.price;
  const bestBid = bids[0]?.price;
  const spread = bestAsk !== undefined && bestBid !== undefined ? decimalDifference(bestAsk, bestBid) : null;
  const mid = bestAsk !== undefined && bestBid !== undefined ? ((Number(bestAsk) + Number(bestBid)) / 2).toFixed(2) : null;
  const spreadPct = spread !== null && mid !== null && Number(mid) > 0 ? ((Number(spread) / Number(mid)) * 100).toFixed(3) : null;

  const level = (l: PublicLevel, share: number, side: 'bid' | 'ask') => (
    <View key={`${side}-${l.price}`} style={styles.tLevel} accessibilityLabel={`${side === 'bid' ? 'Покупка' : 'Продажа'} ${l.price}, объём ${l.size}`}>
      <View style={[styles.depthBar, styles.barRight, { width: `${Math.round(share * 100)}%`, backgroundColor: side === 'bid' ? colors.positiveMuted : colors.negativeMuted }]} />
      <Text style={[typography.tableCell, numeric, styles.tPrice, { color: side === 'bid' ? colors.positive : colors.negative }]}>{formatDecimal(l.price, 2, 2)}</Text>
      <Text style={[typography.tableCell, numeric, styles.tSize]}>{formatDecimal(l.size, 4, 4)}</Text>
    </View>
  );

  return (
    <View style={styles.terminal}>
      <View style={styles.tHead}>
        <Tabs options={[{ value: 'book', label: 'Стакан' }, { value: 'trades', label: 'Сделки' }]} value={tab} onChange={(v) => setTab(v as Tab)} accessibilityLabel="Стакан или сделки" />
        <View style={styles.tHeadRight}>
          <Freshness state={feed.dot} label={feed.label} />
        </View>
      </View>
      {tab === 'trades' ? (
        <TradeTape symbol={symbol} baseAsset={pair?.baseAsset ?? ''} dense limit={rows * 2} />
      ) : (
        <>
          <View style={styles.tSources}>
            <Chip label="VeltriX" selected={source === 'quote'} onPress={() => setSource('quote')} accessibilityLabel="Цены VeltriX со спредом" />
            <Chip label="Bybit" selected={source === 'source'} onPress={() => setSource('source')} accessibilityLabel="Уровни Bybit без спреда" />
          </View>
          <View style={styles.tCols}>
            <Text style={[typography.micro, styles.tColLabel]}>Цена {pair?.quoteAsset ?? ''}</Text>
            <Text style={[typography.micro, styles.tColLabel, styles.right]}>Объём {pair?.baseAsset ?? ''}</Text>
          </View>
          {view === null ? (
            state.status === 'reconnecting' ? <Banner tone="error" title="Нет связи с сервером" message="Переподключаемся автоматически…" /> : <LoadingState message="Подключаемся к стакану…" />
          ) : (
            <View style={state.status !== 'live' && styles.dimmed}>
              <View style={styles.tSide}>{[...asks].reverse().map((l, i) => level(l, shares.asks[asks.length - 1 - i] ?? 0, 'ask'))}</View>
              <View style={styles.tMid} accessible accessibilityLabel={`Средняя цена ${mid ?? 'нет'}, спред ${spread ?? 'нет'}`}>
                <Text style={[typography.heading, numeric, styles.text]}>{mid === null ? '—' : formatDecimal(mid, 2, 2)}</Text>
                <Text style={[typography.caption, numeric, styles.muted]}>
                  спред {spread === null ? '—' : formatDecimal(spread, 2, 2)}
                  {spreadPct !== null ? ` · ${spreadPct.replace('.', ',')}%` : ''}
                </Text>
              </View>
              <View style={styles.tSide}>{bids.map((l, i) => level(l, shares.bids[i] ?? 0, 'bid'))}</View>
            </View>
          )}
          {state.status !== 'live' && book !== null ? <Text style={[typography.caption, { color: colors.warning }]}>Стакан не обновляется: показан последний полученный.</Text> : null}
        </>
      )}
    </View>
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
      {view !== null ? <DepthChart bids={view.bids} asks={view.asks} shares={shares} base={pair?.baseAsset ?? ''} /> : null}
      <PriceSources symbol={symbol} />
      <Text style={[typography.caption, styles.footnote]}>
        Цены VeltriX = уровни Bybit со спредом {config === null ? '—' : formatDecimal(config.spread.askPercent, 4)}%: покупка округляется вверх, продажа вниз до шага цены. Демо-заявки исполняются по этим уровням, начиная с лучшего, и в стакан биржи не попадают. Полосы — накопленный объём до этой цены.
      </Text>
      </>
      ) : null}
    </View>
  );
}

/**
 * Phase 11: the market depth chart — the cumulative volume of the book: bids to the left of the
 * middle (from the deepest level to the best), asks to the right. A taller step = more volume to
 * get through to reach that price. Same shared scale as the bars of the book.
 */
function DepthChart({ bids, asks, shares, base }: { bids: readonly { price: string; size: string }[]; asks: readonly { price: string; size: string }[]; shares: { bids: number[]; asks: number[] }; base: string }) {
  const totalBid = bids.reduce((a, l) => a + (Number(l.size) || 0), 0);
  const totalAsk = asks.reduce((a, l) => a + (Number(l.size) || 0), 0);
  const deepBid = bids[bids.length - 1]?.price ?? null;
  const deepAsk = asks[asks.length - 1]?.price ?? null;
  return (
    <View style={styles.depth} accessible accessibilityLabel={`Глубина рынка: на покупку ${formatDecimal(String(totalBid), 4)} ${base} до цены ${formatDecimal(deepBid, 2, 2)}, на продажу ${formatDecimal(String(totalAsk), 4)} ${base} до ${formatDecimal(deepAsk, 2, 2)}`}>
      <Text style={[typography.label, styles.muted]}>Глубина рынка</Text>
      <View style={styles.depthPlot}>
        <View style={styles.depthHalf}>
          {[...shares.bids].reverse().map((v, i) => (
            <View key={`b${i}`} style={[styles.depthStep, { height: `${Math.max(2, v * 100)}%`, backgroundColor: 'rgba(37, 211, 160, 0.35)', borderTopColor: colors.positive }]} />
          ))}
        </View>
        <View style={styles.depthMid} />
        <View style={styles.depthHalf}>
          {shares.asks.map((v, i) => (
            <View key={`a${i}`} style={[styles.depthStep, { height: `${Math.max(2, v * 100)}%`, backgroundColor: 'rgba(255, 92, 92, 0.30)', borderTopColor: colors.negative }]} />
          ))}
        </View>
      </View>
      <View style={styles.between}>
        <Text style={[typography.caption, numeric, styles.muted]}>{formatDecimal(deepBid, 2, 2)}</Text>
        <Text style={[typography.caption, numeric, styles.muted]}>
          {formatDecimal(String(totalBid), 4)} / {formatDecimal(String(totalAsk), 4)} {base}
        </Text>
        <Text style={[typography.caption, numeric, styles.muted]}>{formatDecimal(deepAsk, 2, 2)}</Text>
      </View>
    </View>
  );
}

/** Phase 11: the depth chart as its own terminal panel (VeltriX prices, 20 levels). */
export function DepthPanel({ symbol }: { symbol: string }) {
  const { config } = useAuth();
  const state = useLiveBook(symbol, 20);
  const view = state.book?.quote ?? null;
  const shares = useMemo(() => (view === null ? { bids: [], asks: [] } : cumulativeShares(view.bids, view.asks)), [view]);
  const pair = config?.pairs.find((p) => p.symbol === symbol);
  if (view === null) return <Text style={[typography.caption, styles.muted]}>Ждём стакан…</Text>;
  return (
    <View style={state.status !== 'live' ? styles.dimmed : undefined}>
      <DepthChart bids={view.bids} asks={view.asks} shares={shares} base={pair?.baseAsset ?? ''} />
    </View>
  );
}

const styles = StyleSheet.create({
  depth: { gap: spacing.xs },
  depthPlot: { height: 96, flexDirection: 'row', alignItems: 'flex-end', borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  depthHalf: { flex: 1, height: '100%', flexDirection: 'row', alignItems: 'flex-end' },
  depthStep: { flex: 1, borderTopWidth: 1.5 },
  depthMid: { width: 1, height: '100%', backgroundColor: colors.border },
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
  denseWrap: { paddingTop: spacing.xs },
  denseRow: { paddingVertical: 2 },
  terminal: { gap: spacing.sm },
  tHead: { flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'space-between' },
  tHeadRight: { paddingBottom: spacing.sm },
  tSources: { flexDirection: 'row', gap: spacing.xs },
  tCols: { flexDirection: 'row', justifyContent: 'space-between', paddingHorizontal: spacing.xs },
  tColLabel: { color: colors.textTertiary },
  right: { textAlign: 'right' },
  tSide: { gap: 1 },
  tLevel: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 2, paddingHorizontal: spacing.xs, borderRadius: 3, overflow: 'hidden' },
  tPrice: { fontWeight: '600' },
  tSize: { color: colors.textSecondary },
  tMid: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', paddingVertical: spacing.sm, paddingHorizontal: spacing.xs, marginVertical: spacing.xs, borderTopWidth: StyleSheet.hairlineWidth, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: colors.hairlineStrong },
  tapeTime: { flex: 1 },
  tapePrice: { flex: 1.3, textAlign: 'right' },
  tapeSize: { flex: 1, textAlign: 'right' },
});
