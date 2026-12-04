import { useEffect } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import type { LiquiditySourceView } from '../api/contracts';
import { api } from '../api/runtime';
import { colors, numeric, spacing, typography } from '../theme';
import { Card, Pill, SectionLabel } from '../ui/kit';
import { formatDecimal } from './format';
import { useRemote } from './hooks';
import { delayText, deviationText, qualitySummary, sourceNote, sourceSpoken, STATUS_LABEL, STATUS_TONE } from './priceSourcesModel';

/**
 * Phase 12: where the price comes from. The execution feed (Bybit) first, then the venues the server
 * compares it with. The venues' prices are theirs: VeltriX does not trade there, and the card says so
 * in the server's own words.
 */
function SourceRow({ source, quoteAsset }: { source: LiquiditySourceView; quoteAsset: string }) {
  const execution = source.role === 'execution';
  const deviation = Number(source.deviationPercent ?? '0');
  return (
    <View style={styles.row} accessible accessibilityLabel={sourceSpoken(source, quoteAsset)}>
      <View style={styles.name}>
        <View style={styles.nameLine}>
          <Text style={[typography.bodyStrong, styles.text]} numberOfLines={2}>
            {source.name}
          </Text>
        </View>
        {/* The execution row is marked by the pill; the venues show how THEY name the pair. */}
        {execution ? (
          <Pill label="Исполнение" tone="accent" />
        ) : (
          <Text style={[typography.caption, styles.muted]} numberOfLines={1}>
            {sourceNote(source)}
          </Text>
        )}
      </View>
      <View style={styles.prices}>
        <Text style={[typography.caption, numeric, styles.text]}>{source.bid === null ? '—' : formatDecimal(source.bid, 8)}</Text>
        <Text style={[typography.caption, numeric, styles.muted]}>{source.ask === null ? '—' : formatDecimal(source.ask, 8)}</Text>
      </View>
      <View style={styles.side}>
        <View style={styles.end}>
          <Pill label={STATUS_LABEL[source.status]} tone={STATUS_TONE[source.status]} />
        </View>
        <Text style={[typography.caption, numeric, execution || source.deviationPercent === null ? styles.muted : { color: Math.abs(deviation) >= 1 ? colors.warning : colors.textSecondary }]}>
          {execution ? `задержка ${delayText(source.latencyMs)}` : `${deviationText(source.deviationPercent)} · ${delayText(source.latencyMs)}`}
        </Text>
      </View>
    </View>
  );
}

export function PriceSources({ symbol }: { symbol: string }) {
  const remote = useRemote(() => api.marketLiquidity(symbol), [symbol], symbol);
  const reload = remote.reload;
  useEffect(() => {
    const timer = setInterval(() => void reload(), 5_000);
    return () => clearInterval(timer);
  }, [reload]);

  const overview = remote.data;
  const view = overview?.pairs[0] ?? null;
  if (overview === null) {
    return (
      <View style={styles.wrap}>
        <SectionLabel>Источники цен</SectionLabel>
        <Text style={[typography.caption, styles.muted]}>{remote.loading ? 'Спрашиваем сервер, откуда цена…' : `Не удалось получить источники: ${remote.error?.message ?? 'ошибка'}`}</Text>
      </View>
    );
  }
  if (!overview.enabled || view === null) {
    return (
      <View style={styles.wrap}>
        <SectionLabel>Источники цен</SectionLabel>
        <Text style={[typography.caption, styles.muted]}>Сравнение с другими биржами на этом сервере выключено. {overview.disclosure}</Text>
      </View>
    );
  }
  const verdict = qualitySummary(view);
  const tint = verdict.tone === 'positive' ? colors.positive : verdict.tone === 'negative' ? colors.negative : colors.textSecondary;
  return (
    <View style={styles.wrap}>
      <SectionLabel>Источники цен</SectionLabel>
      <Card style={styles.card}>
        <View accessibilityRole={verdict.tone === 'negative' ? 'alert' : undefined} style={[styles.verdict, { borderLeftColor: tint }]}>
          <Text style={[typography.bodyStrong, { color: verdict.tone === 'neutral' ? colors.textPrimary : tint }]}>{verdict.title}</Text>
          <Text style={[typography.caption, styles.muted]}>{verdict.text}</Text>
        </View>
        <View style={styles.head}>
          <Text style={[typography.micro, styles.muted, styles.name]}>ИСТОЧНИК</Text>
          <Text style={[typography.micro, styles.muted, styles.prices]}>ЦЕНЫ БИРЖИ</Text>
          <Text style={[typography.micro, styles.muted, styles.side]}>СОСТОЯНИЕ</Text>
        </View>
        {view.sources.map((s) => (
          <SourceRow key={s.id} source={s} quoteAsset={view.quoteAsset} />
        ))}
        <Text style={[typography.caption, styles.muted]}>{overview.disclosure}</Text>
      </Card>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: spacing.sm },
  end: { alignSelf: 'flex-end' },
  card: { gap: spacing.sm },
  text: { color: colors.textPrimary },
  muted: { color: colors.textSecondary },
  verdict: { borderLeftWidth: 3, paddingLeft: spacing.sm, gap: 2 },
  head: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingTop: spacing.xs },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 52, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border, paddingTop: spacing.sm },
  name: { flex: 1.3, minWidth: 0, gap: 4, alignItems: 'flex-start' },
  nameLine: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, flexWrap: 'wrap' },
  prices: { flex: 1, alignItems: 'flex-end', gap: 2, textAlign: 'right' },
  side: { flex: 1.2, alignItems: 'flex-end', gap: 4, textAlign: 'right' },
});
