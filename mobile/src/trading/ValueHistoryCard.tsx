import { useMemo, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { describeError } from '../api/client';
import type { PortfolioHistory } from '../api/contracts';
import { api } from '../api/runtime';
import { PriceChart } from '../components';
import { colors, numeric, spacing, typography } from '../theme';
import { Card, SectionLabel, Segmented } from '../ui/kit';
import { formatDecimal, formatSignedPercent } from './format';
import { useRemote } from './hooks';

type Days = 7 | 30 | 90;
const OPTIONS: { days: Days; label: string; period: '7D' | '30D' | '90D' }[] = [
  { days: 7, label: '7 дней', period: '7D' },
  { days: 30, label: '30 дней', period: '30D' },
  { days: 90, label: '90 дней', period: '90D' },
];

/** Midday UTC of a YYYY-MM-DD day, so the chart and its labels fall on the right date in any time zone. */
const timeOf = (day: string): number => Date.parse(`${day}T12:00:00Z`);

/**
 * «История стоимости · DEMO»: one value per day, recorded by the server when every position had a
 * live price. Days without such a moment are gaps, not filled in. Hidden amounts stay hidden.
 */
export function ValueHistoryCard({ hidden, quoteAsset, compact = false }: { hidden: boolean; quoteAsset: string; compact?: boolean }) {
  const [days, setDays] = useState<Days>(30);
  const history = useRemote<PortfolioHistory>(() => api.portfolioHistory(days), [days]);
  const option = OPTIONS.find((o) => o.days === days) ?? OPTIONS[1];
  const points = useMemo(() => (history.data?.points ?? []).map((p) => ({ time: timeOf(p.day), price: Number(p.equity) })), [history.data]);
  const data = history.data;

  const body = (
    <View>
      <Segmented
        options={OPTIONS.map((item) => ({ value: item.period, label: item.label }))}
        value={option.period}
        onChange={(period) => {
          const next = OPTIONS.find((item) => item.period === period);
          if (next !== undefined) setDays(next.days);
        }}
        accessibilityLabel="Период истории стоимости"
      />

      {data === null ? (
        <Text style={[typography.body, styles.muted, styles.gap]}>{history.loading ? 'Загружаем историю…' : describeError(history.error)}</Text>
      ) : points.length < 2 ? (
        <Text style={[typography.body, styles.muted, styles.gap]}>
          {points.length === 0
            ? 'Стоимость появится после первого снимка счёта.'
            : 'Пока есть одна точка — график появится со второго дня.'}
        </Text>
      ) : hidden ? (
        <Text style={[typography.body, styles.muted, styles.gap]}>Суммы скрыты в настройках. Точек за период: {points.length}.</Text>
      ) : (
        <>
          <Text style={[typography.bodyStrong, numeric, styles.gap, { color: Number(data.changePercent ?? 0) < 0 ? colors.negative : Number(data.changePercent ?? 0) > 0 ? colors.positive : colors.textPrimary }]}>
            {data.changePercent === null ? '—' : formatSignedPercent(data.changePercent)} за период
          </Text>
          <PriceChart
            points={points}
            period={option.period}
            height={compact ? 100 : 160}
            formatValue={(v) => `${formatDecimal(String(Math.round(v * 100) / 100), 2, 2)} ${quoteAsset}`}
            accessibilityLabel={`График стоимости демо-счёта за ${option.label}: ${points.length} дней с данными, изменение ${data.changePercent === null ? 'неизвестно' : `${data.changePercent}%`}.`}
          />
        </>
      )}
      {compact ? null : (
        <Text style={[typography.caption, styles.faint]}>
          Стоимость на последний снимок дня (UTC). Дни без цен всех позиций пропущены.
        </Text>
      )}
    </View>
  );
  return compact ? (
    <View style={styles.compact}>
      <Text style={[typography.caption, styles.muted]}>История стоимости</Text>
      {body}
    </View>
  ) : (
    <>
      <SectionLabel>История стоимости · DEMO</SectionLabel>
      <Card>{body}</Card>
    </>
  );
}

const styles = StyleSheet.create({
  compact: { gap: spacing.sm },
  muted: { color: colors.textSecondary },
  faint: { color: colors.textTertiary, marginTop: spacing.md },
  gap: { marginTop: spacing.md },
});
