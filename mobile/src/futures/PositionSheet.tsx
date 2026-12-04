import { useRef, useState } from 'react';
import { KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { ApiError, describeError } from '../api/client';
import type { FuturesPosition, TradingPairView } from '../api/contracts';
import { api } from '../api/runtime';
import { Button, DemoBadge } from '../components';
import { useReduceMotion } from '../ui/motion';
import { SwipeSheet } from '../ui/SwipeSheet';
import { colors, numeric, radius, spacing, typography } from '../theme';
import { formatDateTime, formatDecimal, formatSigned, formatUsdt } from '../trading/format';
import { Banner, Chip, MetricPill, KeyValue, FeatureCard, Pill, SectionLabel } from '../ui/kit';
import { liquidationDistancePercent, roePercent } from './futuresMath';
import { CLOSE_PERCENTS, SIDE_LABEL, closeSummary, levelEstimate, newRequestId, protectionIssue, quantityForPercent } from './futuresModel';
import { LevelField, PositionFacts, RiskGauge, toneOf } from './futuresParts';

const baseOf = (symbol: string) => symbol.replace(/USDT$/, '');

function Protection({ position, pair, onChanged }: { position: FuturesPosition; pair: TradingPairView | undefined; onChanged: (message: string) => void }) {
  const [stopLoss, setStopLoss] = useState(position.stopLoss ?? '');
  const [takeProfit, setTakeProfit] = useState(position.takeProfit ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const key = useRef<{ id: string; sl: string; tp: string } | null>(null);
  const issue = protectionIssue({ side: position.side, stopLoss, takeProfit, mark: position.markPrice, liquidation: position.liquidationPrice });
  const unchanged = stopLoss === (position.stopLoss ?? '') && takeProfit === (position.takeProfit ?? '');
  const save = async () => {
    if (busy || issue !== null || unchanged) return;
    setBusy(true);
    setError(null);
    if (key.current === null || key.current.sl !== stopLoss || key.current.tp !== takeProfit) key.current = { id: newRequestId('protect'), sl: stopLoss, tp: takeProfit };
    try {
      // Only what changed is sent: an empty field removes the level (null), an untouched one stays as it is.
      await api.futuresProtect(position.positionId, {
        clientRequestId: key.current.id,
        ...(stopLoss !== (position.stopLoss ?? '') ? { stopLoss: stopLoss === '' ? null : stopLoss } : {}),
        ...(takeProfit !== (position.takeProfit ?? '') ? { takeProfit: takeProfit === '' ? null : takeProfit } : {}),
      });
      key.current = null;
      onChanged('Стоп-лосс и тейк-профит обновлены.');
    } catch (e) {
      if (!(e instanceof ApiError) || !e.isOffline) key.current = null;
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  const common = { side: position.side, entry: position.entryPrice, quantity: position.quantity, leverage: position.leverage, tick: pair?.tickSize ?? null } as const;
  const slLine = levelEstimate('Результат на стоп-лоссе', position.stopLossPnl);
  const tpLine = levelEstimate('Результат на тейк-профите', position.takeProfitPnl);
  return (
    <View style={styles.gap}>
      <SectionLabel>Стоп-лосс и тейк-профит</SectionLabel>
      <Text style={[typography.caption, styles.muted]}>Закрывают позицию целиком по цене закрытия, когда цена доходит до уровня. Стоп-лосс должен срабатывать раньше ликвидации. Пустое поле — уровень снят.</Text>
      <LevelField kind="stopLoss" price={stopLoss} onPrice={setStopLoss} error={issue?.field === 'stopLoss' ? issue.message : null} clearHint="Пусто — снять" {...common} />
      {slLine !== null ? <Text style={[typography.caption, { color: toneOf(position.stopLossPnl) }]}>{slLine}</Text> : null}
      <LevelField kind="takeProfit" price={takeProfit} onPrice={setTakeProfit} error={issue?.field === 'takeProfit' ? issue.message : null} clearHint="Пусто — снять" {...common} />
      {tpLine !== null ? <Text style={[typography.caption, { color: toneOf(position.takeProfitPnl) }]}>{tpLine}</Text> : null}
      {error !== null ? <Banner tone="error" title="Уровни не сохранены" message={error} /> : null}
      <View style={styles.row}>
        <View style={styles.flex}>
          <Button label="Сохранить уровни" variant="secondary" onPress={() => void save()} loading={busy} disabled={issue !== null || unchanged} />
        </View>
        {position.stopLoss !== null || position.takeProfit !== null ? (
          <View style={styles.flex}>
            <Button label="Снять оба" variant="secondary" onPress={() => { setStopLoss(''); setTakeProfit(''); }} disabled={busy || (stopLoss === '' && takeProfit === '')} />
          </View>
        ) : null}
      </View>
    </View>
  );
}

function CloseSection({ position, pair, onClosed }: { position: FuturesPosition; pair: TradingPairView | undefined; onClosed: (message: string) => void }) {
  const [percent, setPercent] = useState(100);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const key = useRef<{ id: string; percent: number } | null>(null);
  const base = baseOf(position.symbol);
  const quantity = pair === undefined ? null : quantityForPercent(position.quantity, percent, pair.quantityStep, pair.minQuantity);
  const partial = percent < 100 && quantity !== null;
  const close = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    if (key.current === null || key.current.percent !== percent) key.current = { id: newRequestId('close'), percent };
    try {
      const out = await api.futuresClose(position.positionId, { clientRequestId: key.current.id, ...(partial && quantity !== null ? { quantity } : {}) });
      key.current = null;
      onClosed(closeSummary(out, base));
    } catch (e) {
      if (!(e instanceof ApiError) || !e.isOffline) key.current = null;
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <View style={styles.gap}>
      <SectionLabel>Закрыть позицию</SectionLabel>
      <View style={styles.row} accessibilityRole="radiogroup" accessibilityLabel="Доля закрытия">
        {CLOSE_PERCENTS.map((p) => (
          <Chip key={p} label={`${p}%`} selected={percent === p} onPress={() => setPercent(p)} accessibilityLabel={`Закрыть ${p} процентов${percent === p ? ', выбрано' : ''}`} />
        ))}
      </View>
      {percent < 100 && quantity === null ? <Text style={[typography.caption, styles.muted]}>Такая доля слишком мала — будет закрыта вся позиция.</Text> : null}
      {partial && quantity !== null ? <Text style={[typography.caption, styles.muted]}>Остаётся {formatDecimal(subtract(position.quantity, quantity), 8)} {base}; уровни стоп-лосса и тейк-профита сохраняются.</Text> : null}
      {error !== null ? <Banner tone="error" title="Не закрыто" message={error} /> : null}
      <Button testID="futures-sheet-close" label={partial ? `Закрыть ${percent}% (${formatDecimal(quantity, 8)} ${base})` : 'Закрыть всю позицию'} variant="secondary" onPress={() => void close()} loading={busy} />
    </View>
  );
}

/** a − b for non-negative decimals, exact. */
function subtract(a: string, b: string): string {
  const [ai = '0', af = ''] = a.split('.');
  const [bi = '0', bf = ''] = b.split('.');
  const s = Math.max(af.length, bf.length);
  const d = BigInt(ai + af.padEnd(s, '0')) - BigInt(bi + bf.padEnd(s, '0'));
  const digits = (d < 0n ? 0n : d).toString().padStart(s + 1, '0');
  return s === 0 ? digits : `${digits.slice(0, digits.length - s)}.${digits.slice(digits.length - s)}`;
}

/** The position in full: every number the server holds, levels, partial close. Opens over the list; the data is the live position. */
export function PositionSheet({ position, pair, onDismiss, onClosed, onChanged }: { position: FuturesPosition; pair: TradingPairView | undefined; onDismiss: () => void; onClosed: (message: string) => void; onChanged: (message: string) => void }) {
  const base = baseOf(position.symbol);
  const distance = liquidationDistancePercent(position.side, position.markPrice, position.liquidationPrice);
  const roe = roePercent(position.unrealizedPnl, position.margin);
  const reduceMotion = useReduceMotion();
  return (
    <Modal visible transparent animationType={reduceMotion ? 'none' : 'slide'} onRequestClose={onDismiss} statusBarTranslucent>
      <KeyboardAvoidingView style={styles.backdrop} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <Pressable style={styles.scrim} accessibilityLabel="Закрыть окно позиции" onPress={onDismiss} />
        <SwipeSheet style={styles.sheet} testID="futures-position-sheet" onDismiss={onDismiss}>
          <View style={styles.rowBetween}>
            <View style={styles.row}>
              <Pill label={SIDE_LABEL[position.side]} tone={position.side === 'LONG' ? 'positive' : 'negative'} />
              <Text style={[typography.heading, { color: colors.textPrimary }]}>{base}/USDT · {position.leverage}x</Text>
            </View>
            <Pressable accessibilityRole="button" accessibilityLabel="Готово" onPress={onDismiss} hitSlop={10} style={styles.done}>
              <Text style={[typography.label, { color: colors.accent }]}>Готово</Text>
            </Pressable>
          </View>
          <DemoBadge label="ДЕМО — виртуальные средства" />
          <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets>
            <FeatureCard>
              <Text style={[typography.bodyStrong, { color: colors.textPrimary }]}>Результат сейчас · USDT</Text>
              <Text testID="futures-sheet-pnl" style={[styles.hero, numeric]} numberOfLines={1} adjustsFontSizeToFit accessibilityLabel={`Нереализованный результат: ${position.unrealizedPnl ?? 'нет цены'} USDT${roe === null ? '' : `, ${roe} процентов от маржи`}`}>
                {position.unrealizedPnl === null ? 'нет цены' : formatSigned(position.unrealizedPnl, 4)}
              </Text>
              <View style={styles.row}>
                <MetricPill label={roe === null ? 'ROE —' : `ROE ${formatSigned(roe, 2)} %`} />
                <MetricPill label={`Маржа ${formatUsdt(position.margin, 2)}`} />
              </View>
            </FeatureCard>
            <RiskGauge ratio={position.marginRatioPercent} side={position.side} distance={distance} />
            <SectionLabel>Позиция</SectionLabel>
            <View style={styles.gapSm}>
              <PositionFacts position={position} base={base} distance={distance} />
              <KeyValue label="Объём позиции" value={formatUsdt(position.notional)} />
              <KeyValue label="Маржа (изолированная)" value={formatUsdt(position.margin, 4)} />
              <KeyValue label="Поддерживающая маржа" value={formatUsdt(position.maintenanceMargin, 4)} />
              <KeyValue label="Комиссии уплачено" value={formatUsdt(position.fees, 4)} />
              {position.realizedPnl !== '0' && !/^0(\.0+)?$/.test(position.realizedPnl) ? <KeyValue label="Уже зафиксировано" value={`${formatUsdt(position.realizedPnl, 4)} USDT`} /> : null}
              {position.initialQuantity !== position.quantity ? <KeyValue label="Начальный размер" value={`${formatDecimal(position.initialQuantity, 8)} ${base}`} /> : null}
              <KeyValue label="Открыта" value={formatDateTime(position.openedAt)} />
              <Text style={[typography.caption, styles.muted]}>Финансирование в симуляторе не начисляется.</Text>
            </View>
            <Protection position={position} pair={pair} onChanged={onChanged} />
            <CloseSection position={position} pair={pair} onClosed={onClosed} />
          </ScrollView>
        </SwipeSheet>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: 'flex-end' },
  scrim: { ...StyleSheet.absoluteFillObject, backgroundColor: 'rgba(0,0,0,0.6)' },
  sheet: { maxHeight: '92%', width: '100%', maxWidth: 640, alignSelf: 'center', backgroundColor: colors.surface, borderTopLeftRadius: radius.xl, borderTopRightRadius: radius.xl, padding: spacing.lg, gap: spacing.sm, borderWidth: 1, borderColor: colors.border },
  body: { gap: spacing.md, paddingBottom: spacing.xxxl },
  gap: { gap: spacing.md },
  gapSm: { gap: spacing.xs },
  flex: { flex: 1 },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, flexWrap: 'wrap' },
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm },
  muted: { color: colors.textSecondary },
  hero: { color: colors.textPrimary, fontSize: 40, lineHeight: 46, fontWeight: '700', letterSpacing: -1.4 },
  done: { paddingVertical: spacing.xs, paddingHorizontal: spacing.sm },
});
