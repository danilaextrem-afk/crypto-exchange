import { useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Text, View, StyleSheet } from 'react-native';
import { api } from '../api/runtime';
import type { IndependentSpotExecutionPage } from '../api/independentSpotAccount';
import { startSpotAccountRefresh } from '../api/spotAccountRefresh';
import { spotExecutionFees, spotExecutionNotional } from '../api/spotPortfolio';
import { Button, LoadingState } from '../components';
import { colors, spacing, typography } from '../theme';
import { Card } from '../ui/kit';

const PAGE_SIZE = 10;
type Load = { kind: 'loading' | 'error' } | { kind: 'ready'; value: IndependentSpotExecutionPage };

/** Mounted within the account-keyed component; no private data survives a logout/account switch. */
export function IndependentSpotExecutions({ refreshVersion, hideBalances }: { refreshVersion: number; hideBalances: boolean }) {
  const [before, setBefore] = useState<string | null>(null);
  return <View testID="independent-spot-executions"><Card style={styles.card}>
    <Text accessibilityRole="header" style={styles.title}>Мои исполнения</Text>
    <Text style={styles.note}>Тестовый спот · фактические сделки и комиссии</Text>
    {before !== null && <Button label="К последним исполнениям" variant="secondary" onPress={() => setBefore(null)} />}
    <ExecutionPage key={before ?? 'latest'} before={before} refreshVersion={refreshVersion} hideBalances={hideBalances} onOlder={setBefore} />
  </Card></View>;
}

function ExecutionPage({ before, refreshVersion, hideBalances, onOlder }: {
  before: string | null; refreshVersion: number; hideBalances: boolean; onOlder: (cursor: string) => void;
}) {
  const [page, setPage] = useState<Load>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const refresh = useRef<ReturnType<typeof startSpotAccountRefresh> | null>(null);
  const read = useCallback(async (signal: AbortSignal) => {
    setBusy(true);
    try {
      const value = await api.independentSpotExecutions(PAGE_SIZE, before, signal);
      if (!signal.aborted) setPage({ kind: 'ready', value });
    } catch {
      if (!signal.aborted) setPage({ kind: 'error' });
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }, [before]);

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
      setPage({ kind: 'loading' }); setBusy(false);
    };
    if (AppState.currentState === 'active' || AppState.currentState == null) start();
    const subscription = AppState.addEventListener('change', state => { if (state === 'active') start(); else stop(); });
    return () => { subscription.remove(); stop(); };
  }, [before, read, attempt]));

  useEffect(() => { refresh.current?.request(); }, [refreshVersion]);
  const amount = (value: string) => hideBalances ? '••••' : value;
  return <>
    {page.kind === 'loading' && <LoadingState rows={1} message="Загружаем исполнения…" />}
    {page.kind === 'error' && <Text accessibilityLiveRegion="polite" style={styles.note}>Не удалось загрузить исполнения VeltriX.</Text>}
    {page.kind !== 'loading' && <Button label="Обновить исполнения" variant="secondary" disabled={busy}
      onPress={() => { if (refresh.current) refresh.current.request(); else setAttempt(n => n + 1); }} />}
    {page.kind === 'ready' && page.value.items.length === 0 && <Text style={styles.note}>Исполнений пока нет.</Text>}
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
    {page.kind === 'ready' && page.value.nextCursor !== null && <Button label="Более ранние исполнения" variant="secondary"
      onPress={() => { if (page.value.nextCursor !== null) onOlder(page.value.nextCursor); }} />}
  </>;
}

const styles = StyleSheet.create({
  card: { gap: spacing.sm },
  title: { ...typography.bodyStrong, color: colors.textPrimary },
  note: { ...typography.caption, color: colors.textSecondary, fontVariant: ['tabular-nums'] },
  line: { flexDirection: 'row', justifyContent: 'space-between', flexWrap: 'wrap', gap: spacing.xs },
  row: { borderTopWidth: 1, borderTopColor: colors.hairline, paddingTop: spacing.sm, gap: spacing.xs },
});
