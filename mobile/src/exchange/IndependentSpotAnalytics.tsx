import { useFocusEffect } from 'expo-router';
import { useCallback, useRef, useState } from 'react';
import { AppState, Text, View, StyleSheet } from 'react-native';

import type { IndependentSpotMarket } from '../api/independentSpot';
import type { IndependentSpotExecutionPage, IndependentSpotExecutionFilter } from '../api/independentSpotAccount';
import { api } from '../api/runtime';
import { spotExecutionAnalytics, SPOT_ANALYTICS_LIMIT } from '../api/spotExecutionAnalytics';
import { spotSettlementFlows } from '../api/spotSettlementFlows';
import { spotExecutionActivity } from '../api/spotTurnoverChart';
import { IndependentSpotTurnoverChart } from './IndependentSpotTurnoverChart';
import { Button, LoadingState } from '../components';
import { colors, spacing, typography } from '../theme';

type Analytics = ReturnType<typeof spotExecutionAnalytics>;
type Status = { kind: 'loading' | 'error' } | { kind: 'ready'; value: Analytics; activity: ReturnType<typeof spotExecutionActivity>; page: IndependentSpotExecutionPage };

/** Only mounted on explicit request while balances are visible, under the account/filter key. */
export function IndependentSpotAnalytics({ filter, markets }: { filter: IndependentSpotExecutionFilter; markets: readonly IndependentSpotMarket[] | null }) {
  const [status, setStatus] = useState<Status>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const active = useRef<AbortController | null>(null);
  const { symbol, side, role } = filter;
  useFocusEffect(useCallback(() => {
    const stop = () => {
      active.current?.abort();
      active.current = null;
      setStatus({ kind: 'loading' });
    };
    const start = () => {
      if (active.current) return;
      const controller = new AbortController();
      active.current = controller;
      setStatus({ kind: 'loading' });
      void api.independentSpotExecutions(SPOT_ANALYTICS_LIMIT, null, controller.signal, { symbol, side, role })
        .then(page => { if (!controller.signal.aborted) setStatus({ kind: 'ready', value: spotExecutionAnalytics(page), activity: spotExecutionActivity(page), page }); })
        .catch(() => { if (!controller.signal.aborted) setStatus({ kind: 'error' }); });
    };
    if (AppState.currentState === 'active' || AppState.currentState == null) start();
    const subscription = AppState.addEventListener('change', state => { if (state === 'active') start(); else stop(); });
    return () => { subscription.remove(); stop(); };
  }, [attempt, symbol, side, role]));
  const flows = status.kind === 'ready' && markets !== null ? spotSettlementFlows(status.page, markets) : null;
  return <View style={styles.section} testID="independent-spot-analytics">
    <Text accessibilityRole="header" style={styles.heading}>Торговая статистика</Text>
    <Text style={styles.note}>Снимок по выбранным фильтрам · до {SPOT_ANALYTICS_LIMIT} последних исполнений.</Text>
    <Text style={styles.note}>Валовые объёмы до комиссий. Средняя цена взвешена по объёму (приблизительно). Это не прибыль и не оценка портфеля.</Text>
    {status.kind === 'loading' && <LoadingState rows={1} message="Считаем статистику…" />}
    {status.kind === 'error' && <Text style={styles.note} accessibilityLiveRegion="polite">Не удалось загрузить статистику.</Text>}
    {status.kind !== 'loading' && <Button label="Обновить статистику" variant="secondary" onPress={() => setAttempt(n => n + 1)} />}
    {status.kind === 'ready' && <>
      <Text style={styles.heading}>Исполнений: {status.value.count}</Text>
      <Text style={styles.note}>{status.value.hasEarlier ? 'Есть более ранние исполнения вне этого снимка.' : 'В снимок вошли все исполнения по выбранным фильтрам на момент загрузки.'}</Text>
      <IndependentSpotTurnoverChart activity={status.activity} />
      <View style={styles.section} testID="independent-spot-settlement-flows">
        <Text style={styles.heading}>Изменение активов по сделкам</Text>
        <Text style={styles.note}>Входящие и исходящие суммы исполнений, комиссии и чистое изменение в каждом активе; не остаток счёта и не прибыль.</Text>
        {flows === null ? <Text style={styles.note}>Справочник пар недоступен. Расчёт не выполняется.</Text> : <>
          <Text style={styles.note}>Учтено исполнений: {flows.included} из {status.page.items.length}.</Text>
          {flows.excluded > 0 && <Text style={styles.note}>Данные неполные: исключено {flows.excluded} исполнений с неизвестной парой или неподдерживаемой комиссией.
            {flows.unsupportedSymbols.length > 0 ? ' Пары: ' + flows.unsupportedSymbols.join(', ') : ''}</Text>}
          {flows.assets.map(row => <View style={styles.metrics} key={row.asset}>
            <Text style={styles.heading}>{row.asset} · {row.net}</Text>
            <Text style={styles.note}>Входящие (до комиссии): {row.incoming}</Text>
            <Text style={styles.note}>Исходящие: {row.outgoing}</Text>
            <Text style={styles.note}>Комиссия: {row.fees}</Text>
          </View>)}
        </>}
        <Text style={styles.note}>Реализованная и нереализованная прибыль недоступны: нет подтверждённой себестоимости начальных активов и полного журнала движения средств в этом снимке.</Text>
      </View>
      {status.value.markets.map(market => <View style={styles.section} key={market.symbol}>
        <Text style={styles.heading}>{market.symbol} · Maker {market.maker} / Taker {market.taker}</Text>
        {([{ label: 'Покупки', value: market.buy }, { label: 'Продажи', value: market.sell }]).map(({ label, value }) =>
          <View key={label} style={styles.metrics}>
            <Text style={styles.heading}>{label}: {value.count}</Text>
            <Text style={styles.note}>Объём (базовый актив): {value.quantity}</Text>
            <Text style={styles.note}>Оборот (актив котировки): {value.notional}</Text>
            <Text style={styles.note}>Средняя цена: {value.averagePrice === null ? '—' : '≈ ' + value.averagePrice}</Text>
          </View>)}
      </View>)}
      {status.value.fees.length > 0 && <View style={styles.section}>
        <Text style={styles.heading}>Комиссии в снимке</Text>
        {status.value.fees.map(fee => <Text key={fee.asset} style={styles.note}>{fee.amount} {fee.asset}</Text>)}
      </View>}
    </>}
  </View>;
}

const styles = StyleSheet.create({
  section: { borderTopWidth: 1, borderTopColor: colors.hairline, paddingTop: spacing.sm, gap: spacing.xs },
  heading: { ...typography.bodyStrong, color: colors.textPrimary },
  note: { ...typography.caption, color: colors.textSecondary, fontVariant: ['tabular-nums'] },
  metrics: { gap: spacing.xs, paddingVertical: spacing.xs },
});
