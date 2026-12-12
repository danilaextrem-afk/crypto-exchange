import { useFocusEffect } from 'expo-router';
import { useCallback, useRef, useState } from 'react';
import { AppState, StyleSheet, Text, View } from 'react-native';
import { api } from '../api/runtime';
import { PORTFOLIO_HISTORY_WINDOWS, spotPortfolioHistoryChart, portfolioObservationStats } from '../api/spotPortfolioHistory';
import type { IndependentSpotPortfolioHistoryData, PortfolioHistoryWindow, PortfolioValueChange } from '../api/spotPortfolioHistory';
import { Button, LoadingState } from '../components';
import { Chip } from '../ui/kit';
import { IndependentSpotPortfolioTimeline } from './IndependentSpotPortfolioTimeline';
import { colors, radius, spacing, typography } from '../theme';

function formatTime(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}
function changeText(change: PortfolioValueChange, quote: string): string {
  const percent = change.percent === null ? 'процент недоступен (начальная оценка 0)'
    : change.belowDisplayPercent ? (change.direction === 'down' ? 'снижение' : 'рост') + ' менее 0,01%'
    : change.percent + '%';
  return change.absolute + ' ' + quote + ' · ' + percent;
}
function changeColor(change: PortfolioValueChange) {
  return change.direction === 'up' ? colors.positive : change.direction === 'down' ? colors.negative : colors.textSecondary;
}

type Status = { kind: 'loading' | 'error' } | { kind: 'ready'; history: IndependentSpotPortfolioHistoryData };
export function IndependentSpotPortfolioHistory() {
  const [status, setStatus] = useState<Status>({ kind: 'loading' });
  const [window, setWindow] = useState<PortfolioHistoryWindow>(30);
  const active = useRef<AbortController | null>(null);
  const focused = useRef(false);
  const load = useCallback((action: 'read' | 'capture' | 'enable' | 'disable') => {
    if (!focused.current || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setStatus({ kind: 'loading' });
    const request = action === 'enable' || action === 'disable'
      ? api.setIndependentSpotPortfolioAutoCapture(action === 'enable', controller.signal)
      : api.independentSpotPortfolioHistory(controller.signal, action === 'capture');
    void request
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
    const start = () => { focused.current = true; load('read'); };
    if (AppState.currentState === 'active' || AppState.currentState == null) start();
    const sub = AppState.addEventListener('change', state => { if (state === 'active') start(); else stop(); });
    return () => { sub.remove(); stop(); };
  }, [load]));
  const chart = status.kind === 'ready' ? spotPortfolioHistoryChart(status.history, window) : null;
  const stats = chart ? portfolioObservationStats(chart) : null;
  return <View style={styles.section} testID="independent-spot-portfolio-history">
    <Text style={styles.heading} accessibilityRole="header">История стоимости</Text>
    <Text style={styles.note}>Сохраняйте текущую оценку вручную или включите ежедневное автосохранение. Хранится до 90 дневных снимков (последний сохранённый за каждый UTC-день); показаны последние 90 календарных дней. Прошлые данные не восстанавливаются задним числом.</Text>
    <Button label="Сохранить текущий снимок" variant="secondary" disabled={status.kind === 'loading'} onPress={() => load('capture')} />
    {status.kind === 'loading' && <LoadingState rows={1} message="Загружаем историю…" />}
    {status.kind === 'error' && <>
      <Text style={styles.note} accessibilityLiveRegion="polite">Не удалось получить или сохранить историю. Обновите список перед повтором.</Text>
      <Button label="Обновить историю" variant="secondary" onPress={() => load('read')} />
    </>}
    {status.kind === 'ready' && chart && <>
      {status.history.autoCapture === undefined ? <Text style={styles.note}>Автосохранение недоступно на этой версии сервера.</Text> : <>
        <Text style={styles.heading}>{status.history.autoCapture ? 'Автосохранение включено' : 'Автосохранение выключено'}</Text>
        <Text style={styles.note}>При включении сервер сохраняет снимок один раз за UTC-день, если его ещё нет. Работает без открытого приложения, пока сервер запущен. Скрытые балансы и обслуживание приостанавливают сохранение, пропущенные дни не заполняются.</Text>
        <Button label={status.history.autoCapture ? 'Выключить автосохранение' : 'Включить автосохранение'}
          variant="secondary" onPress={() => load(status.history.autoCapture ? 'disable' : 'enable')} />
        <Button label="Обновить историю" variant="ghost" onPress={() => load('read')} />
      </>}
      <View style={styles.picker}>{PORTFOLIO_HISTORY_WINDOWS.map(days => <Chip key={days} label={days + ' дн.'}
        selected={window === days} onPress={() => setWindow(days)} />)}</View>
      <Text style={styles.note}>Снимков: {chart.recorded} из {chart.days} дней · полных: {chart.complete}. Тестовые {status.history.quoteAsset}, не прибыль.</Text>
      {chart.recorded === 0 && <Text style={styles.note}>Нет сохранённых снимков за этот период.</Text>}
      {chart.recorded > 0 && chart.complete === 0 && <Text style={styles.note}>Нет полных оценок для диаграммы.</Text>}
      {chart.change ? <View style={styles.row}>
        <Text style={styles.heading}>Изменение между полными снимками</Text>
        <Text style={[styles.heading, { color: changeColor(chart.change) }]}>{changeText(chart.change, status.history.quoteAsset)}</Text>
        <Text style={styles.note}>{formatTime(chart.change.from)} — {formatTime(chart.change.to)}</Text>
        <Text style={styles.note}>Изменение оценки учитывает как цены, так и изменение балансов. Это не прибыль и не доходность. Пропущенные дни и частичные оценки исключены.</Text>
      </View> : <Text style={styles.note}>Для сравнения нужны минимум два полных снимка в выбранном периоде.</Text>}
      {stats && <View style={styles.stats} testID="independent-spot-portfolio-observations">
        <Text style={styles.heading} accessibilityRole="header">Статистика сохранённых оценок</Text>
        <Text style={styles.note}>Полных: {stats.complete} · частичных: {stats.partial} · без снимка: {stats.missing}.</Text>
        {stats.high && stats.low && <>
          <Text style={styles.note}>Наблюдавшийся максимум</Text>
          <Text style={styles.heading}>{stats.high.subtotal} {status.history.quoteAsset}</Text>
          <Text style={styles.note}>{formatTime(stats.high.capturedAt)}</Text>
          <Text style={styles.note}>Наблюдавшийся минимум</Text>
          <Text style={styles.heading}>{stats.low.subtotal} {status.history.quoteAsset}</Text>
          <Text style={styles.note}>{formatTime(stats.low.capturedAt)}</Text>
        </>}
        <Text style={styles.note}>Максимальная наблюдавшаяся просадка в процентах</Text>
        {stats.maxDrawdown ? <>
          <Text style={[styles.heading, { color: colors.negative }]}>{changeText(stats.maxDrawdown, status.history.quoteAsset)}</Text>
          <Text style={styles.note}>{formatTime(stats.maxDrawdown.from)} — {formatTime(stats.maxDrawdown.to)}</Text>
        </> : <Text style={styles.heading}>{stats.drawdownComparable ? 'Снижение не наблюдалось' : 'Недостаточно полных оценок с положительной исходной стоимостью'}</Text>}
        <Text style={styles.note}>Сравниваются только сохранённые полные оценки за выбранный период. Внутридневные изменения и пропуски неизвестны; изменения балансов не отделены от цен. Не оценка доходности или риска.</Text>
      </View>}
      {chart.recorded > 0 && <IndependentSpotPortfolioTimeline key={window} chart={chart} quote={status.history.quoteAsset} />}
      {chart.items.map(row => <View key={row.day} style={styles.row} accessible
        accessibilityLabel={`${row.date}, ${row.subtotal} ${status.history.quoteAsset}, ${row.unpriced ? 'частичная оценка' : 'полная оценка'}${row.changeFromPrevious ? ', изменение с ' + formatTime(row.changeFromPrevious.from) + ': ' + changeText(row.changeFromPrevious, status.history.quoteAsset) : ''}`}>
        <View style={styles.line}><Text style={styles.note}>{formatTime(row.capturedAt)}</Text><Text style={styles.heading}>{row.subtotal}</Text></View>
        {row.basisPoints === null ? <Text style={styles.warning}>Частичная оценка: не учтено {row.unpriced}; не сравнивается с полными.</Text> :
          <View style={styles.track}><View style={[styles.bar, { width: `${row.basisPoints / 100}%` }]} /></View>}
        {row.changeFromPrevious && <Text style={[styles.note, { color: changeColor(row.changeFromPrevious) }]}>
          С {formatTime(row.changeFromPrevious.from)}: {changeText(row.changeFromPrevious, status.history.quoteAsset)}
        </Text>}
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
  stats: { gap: spacing.xs, backgroundColor: colors.surfaceSunken, borderRadius: radius.md, padding: spacing.sm },
  line: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', gap: spacing.xs },
  track: { height: 10, borderRadius: radius.pill, backgroundColor: colors.surfaceHigh, overflow: 'hidden' },
  bar: { height: 10, borderRadius: radius.pill, backgroundColor: colors.info },
});
