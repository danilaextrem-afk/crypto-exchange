import { useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { portfolioTimeline, portfolioTimelineSelection } from '../api/spotPortfolioHistory';
import type { PortfolioHistoryChart, PortfolioTimelineSlot } from '../api/spotPortfolioHistory';
import { colors, radius, spacing, typography } from '../theme';

const COLUMN_WIDTH = 48;
const PLOT_HEIGHT = 112;

function details(slot: PortfolioTimelineSlot, quote: string): string {
  if (!slot.point) return slot.date + ' UTC · нет сохранённого снимка';
  const time = new Date(slot.point.capturedAt).toISOString().replace('T', ' ').replace('Z', ' UTC');
  return time + ' · ' + slot.point.subtotal + ' ' + quote + (slot.kind === 'partial'
    ? ' · частичная оценка, не учтено активов: ' + slot.point.unpriced : ' · полная оценка');
}

/** Purely local interaction with already validated, private history. */
export function IndependentSpotPortfolioTimeline({ chart, quote }: { chart: PortfolioHistoryChart; quote: string }) {
  const slots = useMemo(() => portfolioTimeline(chart), [chart]);
  const [selectedDay, setSelectedDay] = useState<number | null>(null);
  const selected = portfolioTimelineSelection(slots, selectedDay);
  const scroll = useRef<ScrollView>(null);
  const positioned = useRef(false);
  if (!selected) return null;
  return <View style={styles.card} testID="independent-spot-portfolio-timeline">
    <Text style={styles.title} accessibilityRole="header">Динамика стоимости</Text>
    <Text style={styles.note}>Нажмите на день для просмотра снимка. Проведите по графику, чтобы открыть более ранние даты.</Text>
    <View style={styles.detail}>
      <Text style={styles.note}>{selected.point ? new Date(selected.point.capturedAt).toISOString().replace('T', ' ').replace('Z', ' UTC') : selected.date + ' UTC'}</Text>
      <Text style={[styles.value, selected.kind === 'partial' && styles.partial]} accessibilityLiveRegion="polite">
        {selected.point ? selected.point.subtotal + ' ' + quote : 'Нет снимка'}
      </Text>
      <Text style={styles.note}>{selected.kind === 'partial'
        ? 'Частичная оценка: не учтено активов — ' + selected.point.unpriced + '. Не включена в масштаб.'
        : selected.kind === 'missing' ? 'Данные за этот день отсутствуют; это не нулевой баланс.'
        : selected.kind === 'tiny' ? 'Ненулевое значение меньше 1% максимума; отмечено точкой вместо столбца.' : 'Полная сохранённая оценка.'}</Text>
    </View>
    <Text style={styles.note}>Максимум полных оценок: {chart.peak === null ? 'нет данных' : chart.peak + ' ' + quote}</Text>
    <ScrollView horizontal ref={scroll} showsHorizontalScrollIndicator
      onContentSizeChange={() => {
        if (positioned.current) return;
        positioned.current = true;
        scroll.current?.scrollTo({ x: Math.max(0, (slots.indexOf(selected) - 3) * COLUMN_WIDTH), animated: false });
      }}
      contentContainerStyle={styles.columns}>
      {slots.map(slot => {
        const active = slot.day === selected.day;
        return <Pressable key={slot.day} testID={'portfolio-timeline-day-' + slot.day}
          accessibilityRole="button" accessibilityState={{ selected: active }} accessibilityLabel={details(slot, quote)}
          onPress={() => setSelectedDay(slot.day)} style={[styles.column, active && styles.activeColumn]}>
          <View style={styles.plot} pointerEvents="none">
            {slot.kind === 'value' ? <View style={[styles.bar, { height: slot.point.basisPoints! / 10000 * PLOT_HEIGHT }, active && styles.activeBar]} />
              : slot.kind === 'zero' ? <View style={styles.zero} />
              : slot.kind === 'tiny' ? <View style={styles.tiny} />
              : <Text style={slot.kind === 'partial' ? styles.partial : styles.note}>{slot.kind === 'partial' ? '◇' : '—'}</Text>}
          </View>
          <Text style={[styles.note, active && styles.activeLabel]}>{slot.date.slice(-5)}</Text>
        </Pressable>;
      })}
    </ScrollView>
    <Text style={styles.note}>Основание столбцов: 0. — нет снимка · ◇ частичная оценка · ○ ноль · ● меньше 1% максимума.</Text>
  </View>;
}

const styles = StyleSheet.create({
  card: { backgroundColor: colors.surfaceSunken, borderRadius: radius.md, padding: spacing.sm, gap: spacing.sm },
  title: { ...typography.bodyStrong, color: colors.textPrimary },
  note: { ...typography.caption, color: colors.textSecondary, fontVariant: ['tabular-nums'] },
  detail: { padding: spacing.sm, gap: spacing.xs, borderRadius: radius.md, backgroundColor: colors.surface },
  value: { ...typography.bodyStrong, color: colors.textPrimary, fontVariant: ['tabular-nums'] },
  partial: { color: colors.warning },
  columns: { flexGrow: 1 },
  column: { width: COLUMN_WIDTH, flexGrow: 1, alignItems: 'center', borderRadius: radius.sm, gap: spacing.xs, paddingVertical: spacing.xs },
  activeColumn: { backgroundColor: colors.surfaceHigh },
  plot: { height: PLOT_HEIGHT, width: '100%', borderBottomWidth: 1, borderBottomColor: colors.border,
    alignItems: 'center', justifyContent: 'flex-end' },
  bar: { width: 22, backgroundColor: colors.info, borderTopLeftRadius: 3, borderTopRightRadius: 3 },
  activeBar: { backgroundColor: colors.accent },
  zero: { width: 7, height: 7, borderRadius: 4, borderColor: colors.info, borderWidth: 1 },
  tiny: { width: 7, height: 7, borderRadius: 4, backgroundColor: colors.info },
  activeLabel: { color: colors.accent },
});
