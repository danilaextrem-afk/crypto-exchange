import { useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Platform, Text, View, StyleSheet } from 'react-native';
import { api } from '../api/runtime';
import type { IndependentSpotExecutionPage, IndependentSpotExecutionFilter } from '../api/independentSpotAccount';
import type { IndependentSpotMarket } from '../api/independentSpot';
import { startSpotAccountRefresh } from '../api/spotAccountRefresh';
import { spotExecutionFees, spotExecutionNotional } from '../api/spotPortfolio';
import { Button, LoadingState } from '../components';
import { colors, spacing, typography } from '../theme';
import { Card, Chip, Segmented } from '../ui/kit';
import { spotExecutionsCsv } from '../api/spotExecutionReport';
import { exportText } from '../trading/exportText';
import { IndependentSpotAnalytics } from './IndependentSpotAnalytics';
import { IndependentSpotAccounting } from './IndependentSpotAccounting';

const PAGE_SIZE = 10;
type Load = { kind: 'loading' | 'error' } | { kind: 'ready'; value: IndependentSpotExecutionPage };

/** Mounted within the account-keyed component; no private data survives a logout/account switch. */
export function IndependentSpotExecutions({ refreshVersion, hideBalances }: { refreshVersion: number; hideBalances: boolean }) {
  const [analyticsOpen, setAnalyticsOpen] = useState(false);
  const [accountingOpen, setAccountingOpen] = useState(false);
  const [before, setBefore] = useState<string | null>(null);
  const [filter, setFilter] = useState<IndependentSpotExecutionFilter>({});
  const [markets, setMarkets] = useState<IndependentSpotMarket[] | null>(null);
  const [marketError, setMarketError] = useState(false);
  const [marketAttempt, setMarketAttempt] = useState(0);
  useEffect(() => { if (hideBalances) { setAnalyticsOpen(false); setAccountingOpen(false); } }, [hideBalances]);
  useEffect(() => {
    const controller = new AbortController();
    setMarketError(false);
    void api.independentSpotMarkets(controller.signal).then(
      rows => { if (!controller.signal.aborted) setMarkets(rows); },
      () => { if (!controller.signal.aborted) setMarketError(true); },
    );
    return () => controller.abort();
  }, [marketAttempt]);
  const updateFilter = (next: IndependentSpotExecutionFilter) => {
    setBefore(null);
    setFilter(next);
  };
  return <View testID="independent-spot-executions"><Card style={styles.card}>
    <Text accessibilityRole="header" style={styles.title}>Мои исполнения</Text>
    <Text style={styles.note}>Тестовый спот · фактические сделки и комиссии</Text>
    <Text style={styles.note}>Фильтры по всей истории</Text>
    <View style={styles.filters}>
      <Chip label="Все пары" selected={filter.symbol === undefined} onPress={() => updateFilter({ ...filter, symbol: undefined })} />
      {markets?.map(market => <Chip key={market.symbol} label={market.symbol} selected={filter.symbol === market.symbol}
        onPress={() => updateFilter({ ...filter, symbol: market.symbol })} />)}
    </View>
    {marketError && <Button label="Повторить загрузку пар" variant="secondary" onPress={() => setMarketAttempt(n => n + 1)} />}
    <Segmented options={[{ value: 'all', label: 'Все стороны' }, { value: 'BUY', label: 'Покупки' }, { value: 'SELL', label: 'Продажи' }] as const}
      value={filter.side ?? 'all'} accessibilityLabel="Сторона исполнения"
      onChange={side => updateFilter({ ...filter, side: side === 'all' ? undefined : side })} />
    <Segmented options={[{ value: 'all', label: 'Все роли' }, { value: 'maker', label: 'Maker' }, { value: 'taker', label: 'Taker' }] as const}
      value={filter.role ?? 'all'} accessibilityLabel="Роль исполнения"
      onChange={role => updateFilter({ ...filter, role: role === 'all' ? undefined : role })} />
    <Button label={analyticsOpen && !hideBalances ? 'Скрыть статистику' : 'Показать статистику'} variant="secondary"
      disabled={hideBalances} onPress={() => setAnalyticsOpen(open => !open)} />
    {hideBalances && <Text style={styles.note}>Статистика недоступна, пока суммы скрыты.</Text>}
    {analyticsOpen && !hideBalances && <IndependentSpotAnalytics key={JSON.stringify([filter.symbol, filter.side, filter.role])} filter={filter} markets={marketError ? null : markets} />}
    <Button label={accountingOpen && !hideBalances ? 'Скрыть себестоимость и P&L' : 'Показать себестоимость и P&L'} variant="secondary"
      disabled={hideBalances || marketError || !markets?.length} onPress={() => setAccountingOpen(open => !open)} />
    {accountingOpen && !hideBalances && !marketError && markets && markets.length > 0 &&
      <IndependentSpotAccounting markets={markets} refreshVersion={refreshVersion} />}
    {before !== null && <Button label="К последним исполнениям" variant="secondary" onPress={() => setBefore(null)} />}
    <ExecutionPage key={JSON.stringify([filter.symbol, filter.side, filter.role, before])} filter={filter} before={before} refreshVersion={refreshVersion} hideBalances={hideBalances} onOlder={setBefore} />
  </Card></View>;
}

function ExecutionPage({ filter, before, refreshVersion, hideBalances, onOlder }: {
  filter: IndependentSpotExecutionFilter;
  before: string | null; refreshVersion: number; hideBalances: boolean; onOlder: (cursor: string) => void;
}) {
  const [page, setPage] = useState<Load>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [exportNotice, setExportNotice] = useState('');
  const exporting = useRef(false);
  const { symbol, side, role } = filter;
  const refresh = useRef<ReturnType<typeof startSpotAccountRefresh> | null>(null);
  const read = useCallback(async (signal: AbortSignal) => {
    setBusy(true);
    try {
      const value = await api.independentSpotExecutions(PAGE_SIZE, before, signal, { symbol, side, role });
      if (!signal.aborted) setPage({ kind: 'ready', value });
    } catch {
      if (!signal.aborted) setPage({ kind: 'error' });
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }, [before, symbol, side, role]);

  useFocusEffect(useCallback(() => {
    let controller: AbortController | null = null;
    const start = () => {
      if (controller || refresh.current) return;
      if (before === null) refresh.current = startSpotAccountRefresh({ refresh: read });
      else { controller = new AbortController(); void read(controller.signal); }
    };
    const stop = () => {
      refresh.current?.stop(); refresh.current = null;
      controller?.abort(); controller = null;
      setPage({ kind: 'loading' }); setBusy(false); setExportNotice('');
    };
    if (AppState.currentState === 'active' || AppState.currentState == null) start();
    const subscription = AppState.addEventListener('change', state => { if (state === 'active') start(); else stop(); });
    return () => { subscription.remove(); stop(); };
  }, [before, read, attempt]));

  useEffect(() => { refresh.current?.request(); }, [refreshVersion]);
  const amount = (value: string) => hideBalances ? '••••' : value;
  const exportPage = async () => {
    if (hideBalances || busy || page.kind !== 'ready' || page.value.items.length === 0 || exporting.current) return;
    exporting.current = true;
    setExportNotice('');
    try {
      const csv = spotExecutionsCsv(page.value.items);
      const result = await exportText('veltrix-sandbox-executions-page.csv', csv);
      if (result !== 'dismissed') setExportNotice(result === 'downloaded' ? 'Скачивание CSV текущей страницы запущено.' : 'CSV передан системному меню «Поделиться».');
    } catch {
      setExportNotice('Не удалось экспортировать CSV.');
    } finally { exporting.current = false; }
  };
  return <>
    {page.kind === 'loading' && <LoadingState rows={1} message="Загружаем исполнения…" />}
    {page.kind === 'error' && <Text accessibilityLiveRegion="polite" style={styles.note}>Не удалось загрузить исполнения VeltriX.</Text>}
    {page.kind !== 'loading' && <Button label="Обновить исполнения" variant="secondary" disabled={busy}
      onPress={() => { if (refresh.current) refresh.current.request(); else setAttempt(n => n + 1); }} />}
    {page.kind === 'ready' && page.value.items.length === 0 && <Text style={styles.note}>Нет исполнений по выбранным фильтрам.</Text>}
    {page.kind === 'ready' && page.value.items.map(row => <View key={row.id} style={styles.row} testID={`spot-execution-${row.id}`}>
      <View style={styles.line}><Text style={styles.title}>{row.symbol}</Text>
        <Text style={[styles.note, { color: row.side === 'BUY' ? colors.positive : colors.negative }]}>{row.side === 'BUY' ? 'Покупка' : 'Продажа'} · {row.role}</Text></View>
      <Text style={styles.note}>Цена: {amount(row.price)} · Объём: {amount(row.quantity)}</Text>
      <Text style={styles.note}>Стоимость в валюте котировки: {amount(spotExecutionNotional(row))}</Text>
      <Text style={styles.note}>Комиссия: {amount(row.fee)} {row.feeAsset}</Text>
      <Text style={styles.note}>Ордер № {row.orderId} · {new Date(row.executedAt).toISOString().slice(0, 19).replace('T', ' ')} UTC</Text>
    </View>)}
    {page.kind === 'ready' && page.value.items.length > 0 && <View style={styles.row}>
      <Text style={styles.title}>Комиссии на этой странице</Text>
      {spotExecutionFees(page.value.items).map(fee => <Text key={fee.asset} style={styles.note}>{amount(fee.amount)} {fee.asset}</Text>)}
    </View>}
    {page.kind === 'ready' && page.value.items.length > 0 && <>
      <Button label={Platform.OS === 'web' ? 'Скачать CSV текущей страницы' : 'Поделиться CSV текущей страницы'}
        variant="secondary" disabled={hideBalances || busy} onPress={() => { void exportPage(); }} />
      <Text style={styles.note}>{hideBalances ? 'Экспорт недоступен, пока суммы скрыты.' : 'Только показанные сделки (тестовые активы). CSV содержит личные суммы; для точных идентификаторов и десятичных значений импортируйте столбцы как текст.'}</Text>
      {!hideBalances && exportNotice !== '' && <Text accessibilityLiveRegion="polite" style={styles.note}>{exportNotice}</Text>}
    </>}
    {page.kind === 'ready' && page.value.nextCursor !== null && <Button label="Более ранние исполнения" variant="secondary"
      onPress={() => { if (page.value.nextCursor !== null) onOlder(page.value.nextCursor); }} />}
  </>;
}

const styles = StyleSheet.create({
  card: { gap: spacing.sm },
  title: { ...typography.bodyStrong, color: colors.textPrimary },
  note: { ...typography.caption, color: colors.textSecondary, fontVariant: ['tabular-nums'] },
  line: { flexDirection: 'row', justifyContent: 'space-between', flexWrap: 'wrap', gap: spacing.xs },
  filters: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
  row: { borderTopWidth: 1, borderTopColor: colors.hairline, paddingTop: spacing.sm, gap: spacing.xs },
});
