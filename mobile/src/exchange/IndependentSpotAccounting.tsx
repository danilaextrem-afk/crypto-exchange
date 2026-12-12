import { useFocusEffect } from 'expo-router';
import { useCallback, useMemo, useState } from 'react';
import { AppState, StyleSheet, Text, View } from 'react-native';
import type { IndependentSpotMarket } from '../api/independentSpot';
import type { SpotAccountingReport } from '../api/spotAccountingEvidence';
import { createSpotAccountingLoad } from '../api/spotAccountingLoad';
import type { AccountingLoad } from '../api/spotAccountingLoad';
import { api } from '../api/runtime';
import { Button, LoadingState } from '../components';
import { colors, spacing, typography } from '../theme';
import { Chip } from '../ui/kit';

const unavailable: Record<Extract<SpotAccountingReport, { kind: 'unavailable' }>['reason'], string> = {
  HISTORY_LIMIT: 'История превышает лимит проверяемого снимка. Частичный расчёт не показывается.',
  UNKNOWN_MARKET: 'Торговая пара больше не доступна.',
  UNSUPPORTED_JOURNAL: 'История содержит операции, себестоимость которых пока нельзя подтвердить.',
  JOURNAL_MISMATCH: 'Не удалось сверить сделки с журналом.',
  BALANCE_MISMATCH: 'Не удалось сверить остатки с торговой историей.',
  INVALID_DATA: 'Серверные данные не прошли проверку.',
  HIDDEN_BALANCES: 'Суммы скрыты в настройках.',
  UNVERIFIED_HISTORY: 'Полнота торговой истории не подтверждена.',
  INVALID_INPUT: 'Данные расчёта не прошли проверку.',
  UNSUPPORTED_FEE: 'Не удалось корректно учесть комиссию.',
  INSUFFICIENT_INVENTORY: 'История не объясняет движение всех активов.',
};
const utc = (time: number) => new Date(time).toISOString().replace('T', ' ').replace('Z', ' UTC');

/** Only mounted with visible balances within the owner-keyed account panel. */
export function IndependentSpotAccounting({ markets, refreshVersion }: {
  markets: readonly IndependentSpotMarket[]; refreshVersion: number;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const market = selected === null ? markets[0] : markets.find(row => row.symbol === selected);
  return <View style={styles.section} testID="independent-spot-accounting">
    <Text accessibilityRole="header" style={styles.heading}>Себестоимость и P&L</Text>
    <Text style={styles.note}>Тестовый спот · FIFO (сначала списываются самые ранние покупки). Расчёт только по подтверждённому снимку журнала, отдельно для каждой пары.</Text>
    <View style={styles.picker}>
      {markets.map(row => <Chip key={row.symbol} label={row.symbol} selected={row.symbol === market?.symbol}
        onPress={() => setSelected(row.symbol)} />)}
    </View>
    {market ? <AccountingPair key={JSON.stringify([market.symbol, refreshVersion])} symbol={market.symbol} /> :
      <Text style={styles.note}>Выберите доступную торговую пару.</Text>}
  </View>;
}

function AccountingPair({ symbol }: { symbol: string }) {
  const [state, setState] = useState<AccountingLoad>({ kind: 'idle' });
  const loader = useMemo(() => createSpotAccountingLoad(signal => api.independentSpotAccountingReport(symbol, signal), setState), [symbol]);
  useFocusEffect(useCallback(() => {
    if (AppState.currentState === 'active' || AppState.currentState == null) loader.start();
    const subscription = AppState.addEventListener('change', current => {
      if (current === 'active') loader.start();
      else loader.stop();
    });
    return () => { subscription.remove(); loader.stop(); };
  }, [loader]));
  return <>
    <Button label={state.kind === 'ready' ? 'Обновить расчёт P&L' : 'Рассчитать P&L'} variant="secondary"
      disabled={state.kind === 'loading'} onPress={() => { void loader.request(); }} />
    {state.kind === 'loading' && <LoadingState rows={1} message="Сверяем торговую историю…" />}
    {state.kind === 'error' && <Text style={styles.warning} accessibilityLiveRegion="polite">
      Не удалось получить расчёт. Попробуйте позже: сервер ограничивает частоту запросов.
    </Text>}
    {state.kind === 'ready' && (state.report.kind === 'unavailable' ?
      <Text style={styles.warning} accessibilityLiveRegion="polite">{unavailable[state.report.reason]}</Text> :
      <AccountingReport report={state.report} />)}
  </>;
}

function AccountingReport({ report }: { report: Extract<SpotAccountingReport, { kind: 'ready' }> }) {
  const q = report.quoteAsset, b = report.baseAsset;
  return <View style={styles.result} testID="independent-spot-accounting-report">
    <Text style={styles.note}>Снимок {report.symbol} · {utc(report.snapshotAt)}. Это тестовые единицы {q}, не реальные деньги и не налоговый отчёт.</Text>
    <View style={styles.tiles}>
      <Metric title="Реализованный P&L" value={report.realized} unit={q} signed />
      <Metric title="Нереализованный P&L" value={report.unrealized} unit={q} signed />
      <Metric title="Известная себестоимость остатка" value={report.remainingKnownCost} unit={q} />
      <Metric title="Остаток с известной стоимостью" value={report.knownRemainingQuantity} unit={b} />
      <Metric title="Остаток с неизвестной стоимостью" value={report.unknownRemainingQuantity} unit={b} />
      <Metric title="Продано с неизвестной стоимостью" value={report.unknownSoldQuantity} unit={b} />
    </View>
    {report.realized === null && report.knownRealized !== null &&
      <Metric title="Реализованный P&L только известной части" value={report.knownRealized} unit={q} signed />}
    {(report.unknownRemainingQuantity !== '0' || report.unknownSoldQuantity !== '0') &&
      <Text style={styles.warning}>У части активов нет подтверждённой себестоимости (например, стартовые начисления). Неизвестная стоимость не равна нулю; общий результат такой части недоступен.</Text>}
    {report.unrealized === null && report.unknownRemainingQuantity === '0' &&
      <Text style={styles.warning}>Для оценки нет подтверждённой цены исполненной сделки не старше 24 часов.</Text>}
    {report.markTime !== null && <Text style={styles.note}>Цена оценки из сделки: {utc(report.markTime)}.</Text>}
    {report.allocatedWithRounding && <Text style={styles.note}>Распределение стоимости по частям лота округлено до {report.quoteScale} знаков; остаток сохраняется в лоте.</Text>}
    <Text style={styles.note}>Комиссии учтены. Данные относятся к моменту снимка, не обновляются автоматически.</Text>
  </View>;
}
function Metric({ title, value, unit, signed = false }: { title: string; value: string | null; unit: string; signed?: boolean }) {
  const tone = signed && value !== null && value !== '0'
    ? (value.startsWith('-') ? colors.negative : colors.positive) : colors.textPrimary;
  return <View style={styles.tile}>
    <Text style={styles.note}>{title}</Text>
    <Text selectable style={[styles.amount, { color: tone }]}>{value === null ? 'Недоступно' :
      (signed && value !== '0' && !value.startsWith('-') ? '+' : '') + value + ' ' + unit}</Text>
  </View>;
}
const styles = StyleSheet.create({
  section: { borderTopWidth: 1, borderTopColor: colors.hairline, paddingTop: spacing.sm, gap: spacing.sm },
  heading: { ...typography.bodyStrong, color: colors.textPrimary },
  note: { ...typography.caption, color: colors.textSecondary, fontVariant: ['tabular-nums'] },
  warning: { ...typography.caption, color: colors.warning },
  picker: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
  result: { gap: spacing.sm },
  tiles: { gap: spacing.xs, flexDirection: 'row', flexWrap: 'wrap' },
  tile: { flexGrow: 1, flexBasis: '45%', minWidth: 0, borderWidth: 1, borderColor: colors.hairline, borderRadius: 12, padding: spacing.sm, gap: spacing.xs },
  amount: { ...typography.bodyStrong, fontVariant: ['tabular-nums'] },
});
