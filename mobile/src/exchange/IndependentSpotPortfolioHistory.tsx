import { useFocusEffect } from 'expo-router';
import { useCallback, useRef, useState } from 'react';
import { AppState, StyleSheet, Text, View } from 'react-native';
import { api } from '../api/runtime';
import { PORTFOLIO_HISTORY_WINDOWS, spotPortfolioHistoryChart } from '../api/spotPortfolioHistory';
import type { IndependentSpotPortfolioHistoryData, PortfolioHistoryWindow } from '../api/spotPortfolioHistory';
import { Button, LoadingState } from '../components';
import { Chip } from '../ui/kit';
import { colors, radius, spacing, typography } from '../theme';

type Status = { kind: 'loading' | 'error' } | { kind: 'ready'; history: IndependentSpotPortfolioHistoryData };
export function IndependentSpotPortfolioHistory() {
  const [status, setStatus] = useState<Status>({ kind: 'loading' });
  const [window, setWindow] = useState<PortfolioHistoryWindow>(30);
  const active = useRef<AbortController | null>(null);
  const focused = useRef(false);
  const load = useCallback((capture: boolean) => {
    if (!focused.current || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setStatus({ kind: 'loading' });
    void api.independentSpotPortfolioHistory(controller.signal, capture)
      .then(history => { if (!controller.signal.aborted) setStatus({ kind: 'ready', history }); })
      .catch(() => { if (!controller.signal.aborted) setStatus({ kind: 'error' }); })
      .finally(() => { if (active.current === controller) active.current = null; });
  }, []);
  useFocusEffect(useCallback(() => {
    const stop = () => {
      focused.current = false;
      active.current?.abort(); active.current = null;
      setStatus({ kind: 'loading' });
    };
    const start = () => { focused.current = true; load(false); };
    if (AppState.currentState === 'active' || AppState.currentState == null) start();
    const sub = AppState.addEventListener('change', state => { if (state === 'active') start(); else stop(); });
    return () => { sub.remove(); stop(); };
  }, [load]));
  const chart = status.kind === 'ready' ? spotPortfolioHistoryChart(status.history, window) : null;
  return <View style={styles.section} testID="independent-spot-portfolio-history">
    <Text style={styles.heading} accessibilityRole="header">История стоимости</Text>
    <Text style={styles.note}>Сохраняйте текущую оценку вручную. Хранится до 90 дневных снимков (последний сохранённый за каждый UTC-день); показаны последние 90 календарных дней. Прошлые данные не восстанавливаются задним числом.</Text>
    <Button label="Сохранить текущий снимок" variant="secondary" disabled={status.kind === 'loading'} onPress={() => load(true)} />
    {status.kind === 'loading' && <LoadingState rows={1} message="Загружаем историю…" />}
    {status.kind === 'error' && <>
      <Text style={styles.note} accessibilityLiveRegion="polite">Не удалось получить или сохранить историю. Обновите список перед повтором.</Text>
      <Button label="Обновить историю" variant="secondary" onPress={() => load(false)} />
    </>}
    {status.kind === 'ready' && chart && <>
      <View style={styles.picker}>{PORTFOLIO_HISTORY_WINDOWS.map(days => <Chip key={days} label={days + ' дн.'}
        selected={window === days} onPress={() => setWindow(days)} />)}</View>
      <Text style={styles.note}>Снимков: {chart.recorded} из {chart.days} дней · полных: {chart.complete}. Тестовые {status.history.quoteAsset}, не прибыль.</Text>
      {chart.recorded === 0 && <Text style={styles.note}>Нет сохранённых снимков за этот период.</Text>}
      {chart.recorded > 0 && chart.complete === 0 && <Text style={styles.note}>Нет полных оценок для диаграммы.</Text>}
      {chart.items.map(row => <View key={row.day} style={styles.row} accessible
        accessibilityLabel={`${row.date}, ${row.subtotal} ${status.history.quoteAsset}, ${row.unpriced ? 'частичная оценка' : 'полная оценка'}`}>
        <View style={styles.line}><Text style={styles.note}>{new Date(row.capturedAt).toISOString().slice(0, 16).replace('T', ' ')} UTC</Text><Text style={styles.heading}>{row.subtotal}</Text></View>
        {row.basisPoints === null ? <Text style={styles.warning}>Частичная оценка: не учтено {row.unpriced}; не сравнивается с полными.</Text> :
          <View style={styles.track}><View style={[styles.bar, { width: `${row.basisPoints / 100}%` }]} /></View>}
      </View>)}
    </>}
  </View>;
}
const styles = StyleSheet.create({
  section: { borderTopWidth: 1, borderTopColor: colors.hairline, paddingTop: spacing.sm, gap: spacing.sm },
  heading: { ...typography.bodyStrong, color: colors.textPrimary, fontVariant: ['tabular-nums'] },
  note: { ...typography.caption, color: colors.textSecondary, fontVariant: ['tabular-nums'] },
  warning: { ...typography.caption, color: colors.warning },
  picker: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
  row: { gap: spacing.xs },
  line: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', gap: spacing.xs },
  track: { height: 10, borderRadius: radius.pill, backgroundColor: colors.surfaceHigh, overflow: 'hidden' },
  bar: { height: 10, borderRadius: radius.pill, backgroundColor: colors.info },
});
