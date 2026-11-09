import { useState } from 'react';
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';

import { describeError } from '../api/client';
import type { DemoPortfolio as Portfolio, PortfolioPosition } from '../api/contracts';
import { api } from '../api/runtime';
import { useSettings } from '../auth/AuthProvider';
import { Button, ErrorState, LoadingState } from '../components';
import { colors, numeric, radius, spacing, typography } from '../theme';
import { Banner, Card, InkPill, LimeSheet, Pill, SectionLabel, sheetInk } from '../ui/kit';
import { AllocationCard } from './AllocationCard';
import { ValueHistoryCard } from './ValueHistoryCard';
import { formatAsset, formatDecimal, formatSigned, formatSignedPercent, formatUsdt, signOf } from './format';
import { useRemote } from './hooks';
import { readable, useLayout } from '../ui/layout';
import { showAlert } from '../ui/dialog';

const colorOf = (value: string | null) => (signOf(value) > 0 ? colors.positive : signOf(value) < 0 ? colors.negative : colors.textSecondary);

function PositionRow({ p, hidden, onTrade }: { p: PortfolioPosition; hidden: boolean; onTrade: (symbol: string) => void }) {
  const closed = p.quantity === '0';
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`Позиция ${p.asset}`} disabled={p.symbol === null} onPress={() => p.symbol !== null && onTrade(p.symbol)} style={styles.position}>
      <View style={styles.flex}>
        <View style={styles.inline}>
          <Text style={[typography.heading, styles.text]}>{p.asset}</Text>
          {closed ? <Pill label="Закрыта" /> : p.priceStatus === 'unavailable' ? <Pill label="Нет цены" tone="warning" /> : null}
        </View>
        <Text style={[typography.caption, styles.muted]}>
          {closed ? 'Реализовано' : `${hidden ? '••••' : formatAsset(p.quantity, p.asset)} · средняя ${formatDecimal(p.averageCost, 2, 2)}`}
        </Text>
      </View>
      <View style={styles.right}>
        {closed ? (
          <Text style={[typography.bodyStrong, numeric, { color: colorOf(p.realizedPnl) }]}>{hidden ? '••••' : formatSigned(p.realizedPnl)}</Text>
        ) : (
          <>
            <Text style={[typography.bodyStrong, numeric, styles.text]}>{hidden ? '••••' : formatDecimal(p.marketValue, 2, 2)}</Text>
            <Text style={[typography.caption, numeric, { color: colorOf(p.unrealizedPnl) }]}>
              {p.unrealizedPnl === null ? 'нет живой цены' : hidden ? '••••' : `${formatSigned(p.unrealizedPnl)} (${formatSignedPercent(p.unrealizedPnlPercent)})`}
            </Text>
          </>
        )}
      </View>
    </Pressable>
  );
}

function SheetValue({ label, value, k }: { label: string; value: string; k: { ink: string; muted: string } }) {
  return (
    <View style={styles.flex}>
      <Text style={[typography.caption, { color: k.muted }]}>{label}</Text>
      <Text style={[typography.bodyStrong, numeric, { color: k.ink }]} numberOfLines={1}>
        {value}
      </Text>
    </View>
  );
}

/** "Демо-счёт" section of the Portfolio tab: value, P&L and positions of the DEMO account. */
export function DemoPortfolio({ onTrade, onOpenHistory, onOpenAnalytics, onOpenJournal }: { onTrade: (symbol?: string) => void; onOpenHistory: () => void; onOpenAnalytics?: () => void; onOpenJournal?: () => void }) {
  const settings = useSettings();
  const hidden = settings.hideBalances;
  const portfolio = useRemote<Portfolio>(() => api.portfolio(), []);
  const [resetting, setResetting] = useState(false);
  const { desktop } = useLayout();
  const dark = desktop;
  const k = sheetInk(dark);

  const reset = () =>
    showAlert('Сбросить демо-счёт?', 'История, позиции и балансы будут удалены, начальный баланс зачислится заново. Отменить нельзя.', [
      { text: 'Отмена', style: 'cancel' },
      {
        text: 'Сбросить',
        style: 'destructive',
        onPress: () => {
          setResetting(true);
          api
            .resetAccount()
            .then(() => portfolio.reload())
            .catch((error: unknown) => showAlert('Не удалось сбросить', describeError(error)))
            .finally(() => setResetting(false));
        },
      },
    ]);

  if (portfolio.loading && portfolio.data === null) return <LoadingState message="Считаем портфель…" />;
  if (portfolio.data === null) return <ErrorState message={describeError(portfolio.error)} onRetry={() => void portfolio.reload()} />;
  const p = portfolio.data;
  const open = p.positions.filter((x) => x.quantity !== '0');
  const closed = p.positions.filter((x) => x.quantity === '0');

  return (
    <ScrollView contentContainerStyle={[styles.content, desktop ? styles.wide : readable]} refreshControl={<RefreshControl tintColor={colors.accent} refreshing={portfolio.refreshing} onRefresh={() => void portfolio.reload()} />}>
      {desktop ? (
        // Computer: value and its history on the left; allocation and positions on the right.
        <View style={styles.deskRow}>
          <View style={styles.deskMain}>
      <LimeSheet dark={dark}>
        <View style={styles.between}>
          <Text style={[typography.bodyStrong, { color: k.ink }]}>Стоимость демо-счёта · {p.quoteAsset}</Text>
          <View style={[styles.demo, { borderColor: k.line }]}>
            <Text style={[typography.micro, { color: k.ink }]}>DEMO</Text>
          </View>
        </View>
        <Text style={[styles.balance, numeric, { color: k.ink }]} numberOfLines={1} adjustsFontSizeToFit accessibilityLabel={hidden ? 'Сумма скрыта' : undefined}>
          {hidden ? '••••••' : p.totals.equity === null ? '—' : formatDecimal(p.totals.equity, 2, 2)}
        </Text>
        <View style={styles.pills}>
          {p.totals.totalPnl === null ? (
            <InkPill dark={dark} label="Итог недоступен: нет живой цены по позиции" />
          ) : (
            <>
              <InkPill dark={dark} label={hidden ? 'PnL ••••' : `PnL ${formatSigned(p.totals.totalPnl)}`} />
              <InkPill dark={dark} label={hidden ? '••••' : `${signOf(p.totals.totalPnl) >= 0 ? '▲' : '▼'} ${formatSignedPercent(p.totals.totalPnlPercent)} с начала`} />
            </>
          )}
        </View>
        <View style={styles.sheetGrid}>
          <SheetValue k={k} label="Свободно" value={hidden ? '••••' : formatDecimal(p.cash, 2, 2)} />
          <SheetValue k={k} label="В позициях" value={hidden ? '••••' : p.totals.positionsValue === null ? '—' : formatDecimal(p.totals.positionsValue, 2, 2)} />
        </View>
        <View style={styles.sheetGrid}>
          <SheetValue k={k} label="Нереализовано" value={hidden ? '••••' : p.totals.unrealizedPnl === null ? '—' : formatSigned(p.totals.unrealizedPnl)} />
          <SheetValue k={k} label="Реализовано" value={hidden ? '••••' : formatSigned(p.totals.realizedPnl)} />
        </View>
        <Text style={[typography.caption, { color: k.muted }]}>Начальный баланс {formatUsdt(p.initialBalance)} · комиссии {formatUsdt(p.totals.feesPaid, 4)}</Text>
      </LimeSheet>
      {!p.pricesComplete ? <View style={styles.gap}><Banner tone="warning" title="Не все цены доступны" message="Стоимость позиций без живой котировки не оценивается — мы не подставляем цены." /></View> : null}

      <ValueHistoryCard hidden={hidden} quoteAsset={p.quoteAsset} />
      <View style={styles.actions}>
        {onOpenAnalytics !== undefined ? <Button label="Аналитика результатов" variant="secondary" onPress={onOpenAnalytics} /> : null}
        {onOpenJournal !== undefined ? <Button label="Журнал сделок" variant="secondary" onPress={onOpenJournal} /> : null}
        <Button label="История операций" variant="secondary" onPress={onOpenHistory} />
        <Button label="Сбросить демо-счёт" variant="danger" loading={resetting} onPress={reset} />
      </View>
      <Text style={[typography.caption, styles.faint]}>
        Позиции оцениваются по цене продажи VeltriX (что вы получили бы, продав сейчас), без комиссии будущей продажи. Средняя цена включает комиссию покупки.
      </Text>
          </View>
          <View style={styles.deskSide}>
      <AllocationCard analytics={p.analytics} hidden={hidden} />

      <SectionLabel>Позиции</SectionLabel>
      {open.length === 0 ? (
        <Card>
          <Text style={[typography.body, styles.muted]}>Открытых позиций нет. Всё на счёте — в {p.quoteAsset}.</Text>
          <Button label="Перейти к торговле" compact onPress={() => onTrade()} style={styles.gap} />
        </Card>
      ) : (
        <Card>{open.map((x) => <PositionRow key={x.asset} p={x} hidden={hidden} onTrade={onTrade} />)}</Card>
      )}
      {closed.length > 0 ? (
        <>
          <SectionLabel>Закрытые позиции</SectionLabel>
          <Card>{closed.map((x) => <PositionRow key={x.asset} p={x} hidden={hidden} onTrade={onTrade} />)}</Card>
        </>
      ) : null}

          </View>
        </View>
      ) : (
        <>
      <LimeSheet dark={dark}>
        <View style={styles.between}>
          <Text style={[typography.bodyStrong, { color: k.ink }]}>Стоимость демо-счёта · {p.quoteAsset}</Text>
          <View style={[styles.demo, { borderColor: k.line }]}>
            <Text style={[typography.micro, { color: k.ink }]}>DEMO</Text>
          </View>
        </View>
        <Text style={[styles.balance, numeric, { color: k.ink }]} numberOfLines={1} adjustsFontSizeToFit accessibilityLabel={hidden ? 'Сумма скрыта' : undefined}>
          {hidden ? '••••••' : p.totals.equity === null ? '—' : formatDecimal(p.totals.equity, 2, 2)}
        </Text>
        <View style={styles.pills}>
          {p.totals.totalPnl === null ? (
            <InkPill dark={dark} label="Итог недоступен: нет живой цены по позиции" />
          ) : (
            <>
              <InkPill dark={dark} label={hidden ? 'PnL ••••' : `PnL ${formatSigned(p.totals.totalPnl)}`} />
              <InkPill dark={dark} label={hidden ? '••••' : `${signOf(p.totals.totalPnl) >= 0 ? '▲' : '▼'} ${formatSignedPercent(p.totals.totalPnlPercent)} с начала`} />
            </>
          )}
        </View>
        <View style={styles.sheetGrid}>
          <SheetValue k={k} label="Свободно" value={hidden ? '••••' : formatDecimal(p.cash, 2, 2)} />
          <SheetValue k={k} label="В позициях" value={hidden ? '••••' : p.totals.positionsValue === null ? '—' : formatDecimal(p.totals.positionsValue, 2, 2)} />
        </View>
        <View style={styles.sheetGrid}>
          <SheetValue k={k} label="Нереализовано" value={hidden ? '••••' : p.totals.unrealizedPnl === null ? '—' : formatSigned(p.totals.unrealizedPnl)} />
          <SheetValue k={k} label="Реализовано" value={hidden ? '••••' : formatSigned(p.totals.realizedPnl)} />
        </View>
        <Text style={[typography.caption, { color: k.muted }]}>Начальный баланс {formatUsdt(p.initialBalance)} · комиссии {formatUsdt(p.totals.feesPaid, 4)}</Text>
      </LimeSheet>
      {!p.pricesComplete ? <View style={styles.gap}><Banner tone="warning" title="Не все цены доступны" message="Стоимость позиций без живой котировки не оценивается — мы не подставляем цены." /></View> : null}

      <ValueHistoryCard hidden={hidden} quoteAsset={p.quoteAsset} />
      <AllocationCard analytics={p.analytics} hidden={hidden} />

      <SectionLabel>Позиции</SectionLabel>
      {open.length === 0 ? (
        <Card>
          <Text style={[typography.body, styles.muted]}>Открытых позиций нет. Всё на счёте — в {p.quoteAsset}.</Text>
          <Button label="Перейти к торговле" compact onPress={() => onTrade()} style={styles.gap} />
        </Card>
      ) : (
        <Card>{open.map((x) => <PositionRow key={x.asset} p={x} hidden={hidden} onTrade={onTrade} />)}</Card>
      )}
      {closed.length > 0 ? (
        <>
          <SectionLabel>Закрытые позиции</SectionLabel>
          <Card>{closed.map((x) => <PositionRow key={x.asset} p={x} hidden={hidden} onTrade={onTrade} />)}</Card>
        </>
      ) : null}

      <View style={styles.actions}>
        {onOpenAnalytics !== undefined ? <Button label="Аналитика результатов" variant="secondary" onPress={onOpenAnalytics} /> : null}
        {onOpenJournal !== undefined ? <Button label="Журнал сделок" variant="secondary" onPress={onOpenJournal} /> : null}
        <Button label="История операций" variant="secondary" onPress={onOpenHistory} />
        <Button label="Сбросить демо-счёт" variant="danger" loading={resetting} onPress={reset} />
      </View>
      <Text style={[typography.caption, styles.faint]}>
        Позиции оцениваются по цене продажи VeltriX (что вы получили бы, продав сейчас), без комиссии будущей продажи. Средняя цена включает комиссию покупки.
      </Text>
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: spacing.lg, paddingBottom: spacing.xxxl },
  wide: { width: '100%', maxWidth: 1320, alignSelf: 'center', paddingHorizontal: spacing.xl },
  deskRow: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.lg },
  deskMain: { flex: 1.25, minWidth: 0 },
  deskSide: { flex: 1, minWidth: 0 },
  flex: { flex: 1 },
  ink: { color: colors.onSheet },
  inkMuted: { color: colors.onSheetMuted },
  demo: { borderWidth: 1.5, borderColor: colors.onSheetLine, borderRadius: radius.pill, paddingHorizontal: spacing.sm, paddingVertical: 2 },
  balance: { color: colors.onSheet, fontSize: 48, lineHeight: 54, fontWeight: '700', letterSpacing: -1.6 },
  pills: { flexDirection: 'row', gap: spacing.sm, flexWrap: 'wrap' },
  sheetGrid: { flexDirection: 'row', gap: spacing.lg, marginTop: spacing.sm },
  between: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: spacing.sm },
  inline: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  text: { color: colors.textPrimary },
  muted: { color: colors.textSecondary },
  faint: { color: colors.textTertiary, marginTop: spacing.sm },
  kvRow: { flexDirection: 'row', gap: spacing.lg, marginTop: spacing.md },
  gap: { marginTop: spacing.md },
  position: { flexDirection: 'row', alignItems: 'center', paddingVertical: spacing.md, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border, gap: spacing.md },
  right: { alignItems: 'flex-end', gap: 2 },
  actions: { gap: spacing.sm, marginTop: spacing.xl },
});
