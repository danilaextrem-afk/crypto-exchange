import { useState } from 'react';
import { RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';

import type { PairPerformance, TradingPerformance } from '../api/contracts';
import { api } from '../api/runtime';
import { Button, EmptyState, ErrorState, LoadingState } from '../components';
import { colors, numeric, radius, spacing, typography } from '../theme';
import { Card, Chip, KeyValue, LimeSheet, Panel, SectionLabel, Stat, sheetInk } from '../ui/kit';
import { readable, useLayout } from '../ui/layout';
import { performanceQuestion } from './analyticsModel';
import { formatAsset, formatDateTime, formatDecimal, formatSigned, formatUsdt, signOf } from './format';
import { useRemote } from './hooks';

/**
 * Phase 11: «Аналитика» — the results of the DEMO account computed on the server from its ledger:
 * realized and unrealized result, the share of profitable sales, fees, funding and per pair figures.
 * Nothing here is estimated on the device.
 */
const DAYS = [7, 30, 90] as const;

const tone = (value: string | null | undefined) => (signOf(value) > 0 ? 'positive' : signOf(value) < 0 ? 'negative' : 'default');

function PairRow({ pair }: { pair: PairPerformance }) {
  return (
    <View style={styles.pairRow} accessible accessibilityLabel={`${pair.symbol}: результат ${formatSigned(pair.realizedPnl)} USDT, продаж ${pair.sells}, прибыльных ${pair.wins}, убыточных ${pair.losses}, комиссии ${formatUsdt(pair.fees, 4)}`}>
      <View style={styles.flex}>
        <Text style={[typography.bodyStrong, styles.text]}>{pair.symbol.replace('USDT', '/USDT')}</Text>
        <Text style={[typography.caption, styles.muted]}>
          продаж {pair.sells} · {pair.winRatePercent === null ? 'нет закрытых' : `прибыльных ${pair.winRatePercent}%`} · объём {formatUsdt(pair.volume)}
        </Text>
      </View>
      <View style={styles.right}>
        <Text style={[typography.bodyStrong, numeric, { color: signOf(pair.realizedPnl) > 0 ? colors.positive : signOf(pair.realizedPnl) < 0 ? colors.negative : colors.textPrimary }]}>{formatSigned(pair.realizedPnl)} USDT</Text>
        <Text style={[typography.caption, numeric, styles.muted]}>комиссии {formatUsdt(pair.fees, 4)}</Text>
      </View>
    </View>
  );
}

function FeeBars({ data }: { data: TradingPerformance['feesByDay'] }) {
  const max = Math.max(...data.map((d) => Number(d.amount)), 0);
  if (data.length === 0 || max <= 0) return <Text style={[typography.body, styles.muted]}>За выбранный период комиссий не было.</Text>;
  return (
    <View style={styles.bars} accessibilityLabel="Комиссии по дням">
      {data.map((d) => (
        <View key={d.day} style={styles.barRow} accessible accessibilityLabel={`${d.day}: ${formatUsdt(d.amount, 4)}`}>
          <Text style={[typography.caption, numeric, styles.muted, styles.barDay]}>{d.day.slice(5)}</Text>
          <View style={styles.barTrack}>
            <View style={[styles.bar, { width: `${Math.max(2, (Number(d.amount) / max) * 100)}%` }]} />
          </View>
          <Text style={[typography.caption, numeric, styles.text, styles.barValue]}>{formatDecimal(d.amount, 4, 2)}</Text>
        </View>
      ))}
    </View>
  );
}

export function AnalyticsScreen({ onAsk, onOpenJournal, onOpenTrade }: { onAsk: (question: string) => void; onOpenJournal: () => void; onOpenTrade: () => void }) {
  const [days, setDays] = useState<(typeof DAYS)[number]>(30);
  const perf = useRemote(() => api.performance(days), [days]);
  const { desktop } = useLayout();

  if (perf.data === null && perf.loading) return <LoadingState message="Считаем результаты по журналу сервера…" />;
  if (perf.data === null) return <ErrorState title="Аналитика недоступна" message={perf.error?.message ?? 'Ошибка'} onRetry={() => void perf.reload()} />;
  const p = perf.data;
  const t = p.totals;
  const ink = sheetInk(desktop);

  const hero = (
    <LimeSheet dark={desktop} style={styles.hero}>
      <Text style={[typography.label, { color: ink.muted }]}>Результат DEMO-торговли</Text>
      <Text style={[styles.heroValue, numeric, { color: ink.ink }]} accessibilityLabel={`Общий результат ${formatSigned(t.totalPnl ?? t.realizedPnl)} USDT`}>
        {formatSigned(t.totalPnl ?? t.realizedPnl)} USDT
      </Text>
      <View style={styles.heroRow}>
        <Text style={[typography.caption, { color: ink.muted }]}>реализованный {formatSigned(t.realizedPnl)}</Text>
        <Text style={[typography.caption, { color: ink.muted }]}>нереализованный {t.unrealizedPnl === null ? 'нет цены' : formatSigned(t.unrealizedPnl)}</Text>
      </View>
    </LimeSheet>
  );

  if (t.orders === 0) {
    return (
      <ScrollView contentContainerStyle={[styles.content, readable]}>
        {hero}
        <EmptyState title="Сделок ещё нет" message="Статистика появится после первой исполненной демо-заявки. Здесь ничего не придумывается." actionLabel="Открыть терминал" onAction={onOpenTrade} />
      </ScrollView>
    );
  }

  return (
    <ScrollView contentContainerStyle={[styles.content, readable]} refreshControl={<RefreshControl tintColor={colors.accent} refreshing={perf.refreshing} onRefresh={() => void perf.reload()} />}>
      {hero}
      <Card style={styles.grid}>
        <Stat label="Прибыльных продаж" value={t.winRatePercent === null ? '—' : `${t.winRatePercent}%`} tone="accent" />
        <Stat label="Выигрыши / проигрыши" value={`${t.wins} / ${t.losses}`} />
        <Stat label="Profit factor" value={t.profitFactor ?? '—'} />
        <Stat label="Комиссии" value={formatUsdt(t.fees, 4)} tone="muted" />
        <Stat label="Средний выигрыш" value={t.averageWin === null ? '—' : formatSigned(t.averageWin)} tone="positive" />
        <Stat label="Средний проигрыш" value={t.averageLoss === null ? '—' : formatSigned(t.averageLoss)} tone="negative" />
        <Stat label="Объём" value={formatUsdt(t.volume)} />
        <Stat label="Заявок с исполнением" value={`${t.orders} · ${t.buys} пок. / ${t.sells} прод.`} />
      </Card>
      <Text style={[typography.caption, styles.muted]}>
        Прибыльная продажа — продажа, результат которой с учётом комиссий и средней цены покупки больше нуля. Profit factor — сумма выигрышей ÷ сумма проигрышей.
      </Text>
      <View style={styles.actions}>
        <Button label="Спросить AI о моей статистике" variant="secondary" onPress={() => onAsk(performanceQuestion(p))} accessibilityHint="Подставит вопрос в AI Assistant; отправите его вы" />
        <Button label="Журнал сделок" variant="secondary" onPress={onOpenJournal} />
      </View>

      <SectionLabel>По парам</SectionLabel>
      <Card>{p.pairs.map((pair) => <PairRow key={pair.symbol} pair={pair} />)}</Card>

      <SectionLabel>Комиссии по дням</SectionLabel>
      <View style={styles.chips} accessibilityRole="radiogroup" accessibilityLabel="Период">
        {DAYS.map((d) => (
          <Chip key={d} label={`${d} дн`} selected={days === d} onPress={() => setDays(d)} accessibilityLabel={`${d} дней${days === d ? ', выбрано' : ''}`} />
        ))}
      </View>
      <Card>
        <FeeBars data={p.feesByDay} />
      </Card>

      <Panel title="Пополнения и сбросы">
        {p.funding.map((f, i) => (
          <KeyValue key={`${f.at}-${i}`} label={`${f.kind === 'INITIAL_DEPOSIT' ? 'Начальный баланс' : 'Сброс счёта'} · ${formatDateTime(f.at)}`} value={formatAsset(f.amount, f.asset, 2)} />
        ))}
        <Text style={[typography.caption, styles.muted]}>Это DEMO: деньги не вносятся и не выводятся, виртуальный баланс зачисляется при открытии и сбросе счёта.</Text>
      </Panel>

      <SectionLabel>Последние исполнения</SectionLabel>
      <Card>
        {p.recentTrades.slice(0, 12).map((e, i) => (
          <View key={`${e.orderId}-${e.at}-${i}`} style={[styles.pairRow, i > 0 && styles.divider]}>
            <View style={styles.flex}>
              <Text style={[typography.bodyStrong, { color: e.side === 'BUY' ? colors.positive : colors.negative }]}>
                {e.side === 'BUY' ? 'Покупка' : 'Продажа'} {formatAsset(e.quantity, e.asset)}
              </Text>
              <Text style={[typography.caption, styles.muted]}>
                {formatDateTime(e.at)} · по {formatDecimal(e.price, 2, 2)} · комиссия {formatDecimal(e.fee, 4)}
              </Text>
            </View>
            {e.realizedPnl !== null ? <Text style={[typography.bodyStrong, numeric, { color: tone(e.realizedPnl) === 'positive' ? colors.positive : tone(e.realizedPnl) === 'negative' ? colors.negative : colors.textPrimary }]}>{formatSigned(e.realizedPnl)}</Text> : null}
          </View>
        ))}
      </Card>
      <Text style={[typography.caption, styles.muted]}>Посчитано сервером {formatDateTime(p.generatedAt)} по журналу движения средств. Только DEMO.</Text>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: spacing.lg, gap: spacing.md, paddingBottom: spacing.xxxl },
  flex: { flex: 1, minWidth: 0 },
  text: { color: colors.textPrimary },
  muted: { color: colors.textSecondary },
  hero: { gap: spacing.xs },
  heroValue: { fontSize: 34, fontWeight: '800', letterSpacing: -0.5 },
  heroRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.md },
  grid: { flexDirection: 'row', flexWrap: 'wrap', rowGap: spacing.md, columnGap: spacing.lg },
  actions: { gap: spacing.sm },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
  pairRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, paddingVertical: spacing.sm, minHeight: 44 },
  divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  right: { alignItems: 'flex-end' },
  bars: { gap: spacing.xs },
  barRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  barDay: { width: 44 },
  barTrack: { flex: 1, height: 10, borderRadius: radius.pill, backgroundColor: colors.surfaceHigh, overflow: 'hidden' },
  bar: { height: 10, borderRadius: radius.pill, backgroundColor: colors.accent },
  barValue: { width: 64, textAlign: 'right' },
});
