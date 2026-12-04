import { memo, useEffect, useState } from 'react';
import type { GestureResponderEvent, LayoutChangeEvent } from 'react-native';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { FuturesPosition, FuturesSide } from '../api/contracts';
import { colors, numeric, radius, spacing, typography } from '../theme';
import { formatDecimal, formatSigned, formatUsdt, signOf } from '../trading/format';
import { Chip, KeyValue, TextField } from '../ui/kit';
import { ALERT_TEXT, type LevelKind, type RiskState, fractionFromLeverage, leverageFromFraction, liquidationAlert, pnlAtPrice, priceForPnl, priceForRoe, riskState, roeAtPrice } from './futuresMath';
import { riskBarPercent, sanitizeAmount } from './futuresModel';

export const toneOf = (value: string | null) => (signOf(value) > 0 ? colors.positive : signOf(value) < 0 ? colors.negative : colors.textPrimary);
export const sideColor = (side: FuturesSide) => (side === 'LONG' ? colors.positive : colors.negative);
const stateColor = (s: RiskState) => (s === 'critical' || s === 'high' ? colors.negative : s === 'medium' ? colors.warning : s === 'low' ? colors.positive : colors.textTertiary);
const STATE_LABEL: Record<RiskState, string> = { none: 'нет живой цены', low: 'Низкий риск', medium: 'Средний риск', high: 'Высокий риск', critical: 'Критический уровень' };

/** Long / Short: green = long, red = short, in the control, the button and the numbers alike. */
export function SideSwitch({ value, onChange }: { value: FuturesSide; onChange: (side: FuturesSide) => void }) {
  const item = (side: FuturesSide, label: string) => {
    const active = value === side;
    return (
      <Pressable
        key={side}
        testID={side === 'LONG' ? 'futures-side-long' : 'futures-side-short'}
        accessibilityRole="radio"
        accessibilityState={{ selected: active }}
        accessibilityLabel={`${label}${active ? ', выбрано' : ''}`}
        onPress={() => onChange(side)}
        style={[styles.sideItem, active && (side === 'LONG' ? styles.sideLongOn : styles.sideShortOn)]}
      >
        <Text style={[typography.bodyStrong, { color: side === 'LONG' ? colors.sheet : colors.negative, opacity: active ? 1 : 0.6 }]}>{label}</Text>
      </Pressable>
    );
  };
  return (
    <View style={styles.sideRow} accessibilityRole="radiogroup" accessibilityLabel="Направление">
      {item('LONG', 'Лонг (рост)')}
      {item('SHORT', 'Шорт (падение)')}
    </View>
  );
}

/** Leverage: slider (drag or tap on the track), − / + and the preset chips up to the pair's limit. */
export function LeverageControl({ value, min, max, presets, onChange }: { value: number; min: number; max: number; presets: readonly number[]; onChange: (leverage: number) => void }) {
  const [width, setWidth] = useState(0);
  const set = (e: GestureResponderEvent) => {
    if (width <= 0) return;
    onChange(leverageFromFraction(e.nativeEvent.locationX / width, min, max));
  };
  const fraction = fractionFromLeverage(value, min, max);
  return (
    <View style={styles.gapSm}>
      <View style={styles.rowBetween}>
        <Text style={[typography.label, { color: colors.textSecondary }]}>Плечо (максимум для пары — {max}x)</Text>
        <Text testID="futures-leverage-value" style={[typography.heading, numeric, { color: colors.textPrimary }]}>{value}x</Text>
      </View>
      <View style={styles.sliderRow}>
        <Pressable testID="futures-leverage-minus" accessibilityRole="button" accessibilityLabel="Уменьшить плечо" disabled={value <= min} onPress={() => onChange(value - 1)} style={[styles.step, value <= min && styles.stepOff]}>
          <Text style={[typography.heading, { color: colors.textPrimary }]}>−</Text>
        </Pressable>
        <View
          testID="futures-leverage-slider"
          accessible
          accessibilityRole="adjustable"
          accessibilityLabel="Ползунок плеча"
          accessibilityValue={{ min, max, now: value, text: `${value}x` }}
          accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
          onAccessibilityAction={(e: { nativeEvent: { actionName: string } }) => onChange(Math.max(min, Math.min(max, value + (e.nativeEvent.actionName === 'increment' ? 1 : -1))))}
          onLayout={(e: LayoutChangeEvent) => setWidth(e.nativeEvent.layout.width)}
          onStartShouldSetResponder={() => true}
          onMoveShouldSetResponder={() => true}
          onResponderGrant={set}
          onResponderMove={set}
          style={styles.track}
        >
          <View pointerEvents="none" style={styles.rail} />
          <View pointerEvents="none" style={[styles.trackFill, { width: `${fraction * 100}%` }]} />
          <View pointerEvents="none" style={[styles.thumb, { left: `${fraction * 100}%` }]} />
        </View>
        <Pressable testID="futures-leverage-plus" accessibilityRole="button" accessibilityLabel="Увеличить плечо" disabled={value >= max} onPress={() => onChange(value + 1)} style={[styles.step, value >= max && styles.stepOff]}>
          <Text style={[typography.heading, { color: colors.textPrimary }]}>+</Text>
        </Pressable>
      </View>
      <View style={styles.row} accessibilityRole="radiogroup" accessibilityLabel="Плечо">
        {presets.map((l) => (
          <Chip key={l} label={`${l}x`} selected={value === l} onPress={() => onChange(l)} accessibilityLabel={`Плечо ${l}x${value === l ? ', выбрано' : ''}`} />
        ))}
      </View>
    </View>
  );
}

type LevelMode = 'price' | 'roe' | 'pnl';
const MODE_LABEL: Record<LevelMode, string> = { price: 'Цена', roe: '% от маржи', pnl: 'USDT' };
const ROE_PRESETS: Record<LevelKind, readonly string[]> = { stopLoss: ['10', '25', '50'], takeProfit: ['10', '25', '50', '100'] };

/**
 * One protective level: type a PRICE, or a target in % of the margin (ROE) or in USDT — either converts to a price on the tick grid.
 * The price is what is sent; the line below shows what the level means (ROE and result before fees) so it is never a surprise.
 */
export function LevelField({ kind, side, price, onPrice, entry, quantity, leverage, tick, error, clearHint }: { kind: LevelKind; side: FuturesSide; price: string; onPrice: (price: string) => void; entry: string | null; quantity: string | null; leverage: number; tick: string | null; error: string | null; clearHint?: string }) {
  const [mode, setMode] = useState<LevelMode>('price');
  const [text, setText] = useState('');
  const name = kind === 'stopLoss' ? 'Стоп-лосс' : 'Тейк-профит';
  const id = kind === 'stopLoss' ? 'sl' : 'tp';
  useEffect(() => {
    // the price was changed from outside (reset after opening, position changed): the converter text is stale
    if (price === '') setText('');
  }, [price]);
  const convert = (raw: string, m: LevelMode) => {
    if (raw === '' || raw === '0' || entry === null) return '';
    if (m === 'roe') return priceForRoe({ side, kind, entry, leverage, roe: raw, tick }) ?? '';
    if (m === 'pnl' && quantity !== null) return priceForPnl({ side, kind, entry, quantity, amount: raw, tick }) ?? '';
    return '';
  };
  const edit = (raw: string) => {
    const clean = sanitizeAmount(raw, mode === 'price' ? 8 : 2);
    setText(clean);
    onPrice(mode === 'price' ? clean : convert(clean, mode));
  };
  const switchMode = (m: LevelMode) => {
    setMode(m);
    setText('');
    if (m !== 'price') onPrice('');
  };
  const roe = entry !== null && price !== '' ? roeAtPrice(side, entry, leverage, price) : null;
  const pnl = entry !== null && quantity !== null && price !== '' ? pnlAtPrice(side, entry, quantity, price) : null;
  return (
    <View style={styles.gapSm}>
      <View style={styles.row} accessibilityRole="radiogroup" accessibilityLabel={`${name}: способ задания`}>
        {(Object.keys(MODE_LABEL) as LevelMode[]).map((m) => (
          <Chip key={m} label={MODE_LABEL[m]} selected={mode === m} onPress={() => switchMode(m)} accessibilityLabel={`${name} — ${MODE_LABEL[m]}${mode === m ? ', выбрано' : ''}`} />
        ))}
      </View>
      {mode === 'price' ? (
        <TextField label={`${name}, цена`} value={price} onChangeText={(t) => edit(t)} keyboardType="decimal-pad" placeholder={clearHint ?? 'Необязательно'} error={error} />
      ) : (
        <>
          <TextField
            label={mode === 'roe' ? `${name}, % от маржи` : `${name}, USDT (${kind === 'stopLoss' ? 'убыток' : 'прибыль'} до комиссии)`}
            value={text}
            onChangeText={edit}
            keyboardType="decimal-pad"
           
            placeholder={entry === null ? 'Сначала нужна цена входа' : 'Например, 25'}
            error={error}
          />
          {mode === 'roe' ? (
            <View style={styles.row}>
              {ROE_PRESETS[kind].map((p) => (
                <Chip key={p} label={`${p}%`} selected={text === p} onPress={() => { setText(p); onPrice(convert(p, 'roe')); }} accessibilityLabel={`${name}: ${p} процентов от маржи`} />
              ))}
            </View>
          ) : null}
          <Text testID={`futures-${id}-converted`} style={[typography.caption, { color: colors.textSecondary }]}>{price === '' ? (entry === null ? 'Цена появится, когда будет расчёт позиции.' : 'Цена уровня: —') : `Цена уровня: ${formatUsdt(price, 8)}`}</Text>
        </>
      )}
      {roe !== null && price !== '' ? (
        <Text style={[typography.caption, { color: toneOf(roe) }]} testID={`futures-${id}-meaning`}>
          На этом уровне: {formatSigned(roe, 2)} % от маржи{pnl !== null ? ` · ${formatSigned(pnl, 4)} USDT до комиссии` : ''}
        </Text>
      ) : null}
    </View>
  );
}

/** Margin-ratio gauge: three bands (the server's thresholds 30 / 60 %), a marker at the current value, a text for the screen reader. */
export const RiskGauge = memo(function RiskGauge({ ratio, side, distance }: { ratio: string | null; side: FuturesSide; distance: string | null }) {
  const state = riskState(ratio);
  const alert = liquidationAlert(ratio, distance);
  const pct = riskBarPercent(ratio);
  return (
    <View style={styles.gapSm}>
      <View style={styles.rowBetween}>
        <Text style={[typography.caption, { color: stateColor(state) }]}>{STATE_LABEL[state]}</Text>
        <Text style={[typography.caption, numeric, { color: colors.textSecondary }]}>{ratio === null ? '—' : `${formatDecimal(ratio, 2)} % (100 % = ликвидация)`}</Text>
      </View>
      <View style={styles.gauge} accessibilityRole="progressbar" accessibilityLabel="Близость к ликвидации" accessibilityValue={{ min: 0, max: 100, now: pct }}>
        <View style={[styles.band, { width: '30%', backgroundColor: colors.positiveMuted }]} />
        <View style={[styles.band, { width: '30%', backgroundColor: colors.warningMuted }]} />
        <View style={[styles.band, { width: '40%', backgroundColor: colors.negativeMuted }]} />
        <View pointerEvents="none" style={[styles.fillBar, { width: `${pct}%`, backgroundColor: stateColor(state) }]} />
      </View>
      {distance !== null ? <Text style={[typography.caption, { color: colors.textSecondary }]}>До цены ликвидации: {formatDecimal(distance, 2)} % от цены ({side === 'LONG' ? 'вниз' : 'вверх'})</Text> : null}
      {alert !== 'none' ? (
        <Text testID="futures-liq-warning" accessibilityRole="alert" style={[typography.caption, { color: alert === 'danger' ? colors.negative : colors.warning }]}>{ALERT_TEXT[alert]}</Text>
      ) : null}
    </View>
  );
});

/** Current result: absolute and as ROE on the margin. */
export function PnlLine({ pnl, roe, label = 'Результат сейчас' }: { pnl: string | null; roe: string | null; label?: string }) {
  return (
    <View style={styles.rowBetween} accessible accessibilityLabel={`Нереализованный результат: ${pnl ?? 'нет цены'} USDT${roe === null ? '' : `, ${roe} процентов от маржи`}`}>
      <Text style={[typography.caption, { color: colors.textSecondary }]}>{label}</Text>
      <View style={styles.pnlRight}>
        <Text style={[typography.heading, numeric, { color: toneOf(pnl) }]}>{pnl === null ? 'нет цены' : `${formatSigned(pnl, 4)} USDT`}</Text>
        {roe !== null ? <Text style={[typography.caption, numeric, { color: toneOf(roe) }]}>ROE {formatSigned(roe, 2)} %</Text> : null}
      </View>
    </View>
  );
}

export function PositionFacts({ position, base, distance }: { position: FuturesPosition; base: string; distance: string | null }) {
  return (
    <View style={styles.gapSm}>
      <KeyValue label="Размер" value={`${formatDecimal(position.quantity, 8)} ${base}`} />
      <KeyValue label="Цена входа" value={formatUsdt(position.entryPrice)} />
      <KeyValue label="Цена закрытия сейчас" value={position.markPrice === null ? '—' : formatUsdt(position.markPrice)} />
      <KeyValue label="Цена ликвидации" value={`${formatUsdt(position.liquidationPrice)}${distance === null ? '' : ` (${formatDecimal(distance, 2)} %)`}`} tone="negative" />
    </View>
  );
}

const styles = StyleSheet.create({
  gapSm: { gap: spacing.xs },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, flexWrap: 'wrap' },
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm },
  pnlRight: { alignItems: 'flex-end' },
  sideRow: { flexDirection: 'row', gap: spacing.sm },
  sideItem: { flex: 1, minHeight: 52, alignItems: 'center', justifyContent: 'center', borderRadius: radius.pill, borderWidth: 1, borderColor: 'transparent', backgroundColor: colors.surfaceElevated },
  sideLongOn: { borderColor: 'rgba(210, 245, 160, 0.55)', backgroundColor: 'rgba(210, 245, 160, 0.14)' },
  sideShortOn: { borderColor: 'rgba(255, 95, 87, 0.55)', backgroundColor: colors.negativeMuted },
  sliderRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  step: { width: 44, height: 44, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.surfaceElevated, borderWidth: 1, borderColor: colors.border },
  stepOff: { opacity: 0.4 },
  track: { flex: 1, height: 44, justifyContent: 'center' },
  rail: { position: 'absolute', left: 0, right: 0, height: 6, borderRadius: 3, backgroundColor: colors.surfaceSunken },
  trackFill: { position: 'absolute', left: 0, height: 6, borderRadius: 3, backgroundColor: colors.sheet },
  thumb: { position: 'absolute', width: 22, height: 22, marginLeft: -11, borderRadius: 11, backgroundColor: colors.sheet, borderWidth: 2, borderColor: colors.surface },
  gauge: { height: 8, borderRadius: 4, overflow: 'hidden', flexDirection: 'row', backgroundColor: colors.surfaceSunken },
  band: { height: 8 },
  fillBar: { position: 'absolute', left: 0, top: 3, height: 2 },
});
