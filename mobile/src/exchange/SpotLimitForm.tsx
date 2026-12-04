import { useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, TextInput, View } from 'react-native';
import { ApiError, newClientOrderId } from '../api/client';
import type { IndependentSpotMarket } from '../api/independentSpot';
import { api } from '../api/runtime';
import { limitValues, spotLimitPreview, spotPlacementMessage, spotModeDescription, SPOT_ORDER_MODES } from '../api/spotLimit';
import type { SpotLimit, SpotOrderMode } from '../api/spotLimit';
import { Button } from '../components';
import { colors, spacing, typography } from '../theme';

// Keep an unresolved intent across tab navigation. Each signed-in owner has a separate key.
const pending = new Map<string, SpotLimit>();

export function SpotLimitForm({ market, owner, onCommitted }: {
  market: IndependentSpotMarket; owner: string; onCommitted: () => void;
}) {
  const key = JSON.stringify([owner, market.symbol]);
  const previous = pending.get(key);
  const [price, setPrice] = useState(previous?.limitPrice ?? '');
  const [quantity, setQuantity] = useState(previous?.quantity ?? '');
  const [side, setSide] = useState<'BUY' | 'SELL'>(previous?.side ?? 'BUY');
  const [mode, setMode] = useState<SpotOrderMode>(previous?.timeInForce ?? 'GTC');
  const preview = spotLimitPreview(market, side, price, quantity);
  const [message, setMessage] = useState(previous ? 'Проверьте результат предыдущей отправки.' : '');
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const locked = busy || !!previous;

  async function submit() {
    if (request.current) return;
    let intent = pending.get(key);
    if (!intent) {
      const values = limitValues(market, price, quantity);
      if (values.error !== undefined) { setMessage(values.error); return; }
      intent = { clientRequestId: newClientOrderId(), symbol: market.symbol,
        side, timeInForce: mode, quantity: values.quantity, limitPrice: values.limitPrice };
    }
    pending.set(key, intent);
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setMessage('Отправляем тестовую заявку…');
    try {
      let receipt = await api.submitSandboxLimit(intent, controller.signal);
      for (let attempt = 0; receipt.state === 'PENDING' && attempt < 12; attempt++) {
        setMessage('Заявка в очереди тестового рынка…');
        await new Promise((resolve) => setTimeout(resolve, 400));
        receipt = await api.sandboxCommand(receipt.sequence, controller.signal);
      }
      if (controller.signal.aborted) return;
      if (receipt.state === 'PENDING') { setMessage('Обработка продолжается. Проверьте результат.'); return; }
      pending.delete(key);
      if (receipt.orderId) {
        setQuantity('');
        setMessage(`№ ${receipt.orderId}: ${spotPlacementMessage(receipt.reason)}`);
        onCommitted();
      } else {
        setMessage(spotPlacementMessage(receipt.reason));
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && [400, 403, 422].includes(error.status)) {
        pending.delete(key);
        setMessage(error.message);
      } else {
        setMessage('Результат не подтверждён. Повтор использует тот же номер запроса.');
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false);
      request.current = null;
    }
  }

  return <View style={styles.form} testID="sandbox-limit-form">
    <Text accessibilityRole="header" style={styles.title}>Тестовая лимитная заявка</Text>
    <Text style={styles.label}>{market.base}/{market.quote} · Sandbox</Text>
    <View style={styles.sides}>{(['BUY', 'SELL'] as const).map((value) => {
      const label = value === 'BUY' ? 'Покупка' : 'Продажа';
      return <Button key={value} testID={'sandbox-limit-side-' + value} disabled={locked} label={label} accessibilityLabel={side === value ? label + ', выбрано' : label}
        variant={side === value ? 'primary' : 'secondary'} onPress={() => { setSide(value); setMessage(''); }} />;
    })}</View>
    <Text style={styles.label}>Режим исполнения</Text>
    <View style={styles.sides}>{SPOT_ORDER_MODES.map((value) => {
      const label = value === 'POST_ONLY' ? 'Post Only' : value;
      return <Button key={value} testID={'sandbox-limit-mode-' + value} disabled={locked} label={label}
        accessibilityLabel={mode === value ? label + ', выбрано' : label} accessibilityHint={spotModeDescription[value]}
        variant={mode === value ? 'primary' : 'secondary'} onPress={() => { setMode(value); setMessage(''); }} />;
    })}</View>
    <Text style={styles.label}>{spotModeDescription[mode]}</Text>
    <Text style={styles.label}>Лимитная цена, {market.quote}</Text>
    <TextInput accessibilityLabel="Лимитная цена" style={styles.input} keyboardType="decimal-pad"
      value={price} editable={!locked} onChangeText={(v) => { setPrice(v); setMessage(''); }} />
    <Text style={styles.label}>Количество, {market.base}</Text>
    <TextInput accessibilityLabel="Количество в заявке" style={styles.input} keyboardType="decimal-pad"
      value={quantity} editable={!locked} onChangeText={(v) => { setQuantity(v); setMessage(''); }} />
    {preview && <View style={styles.form} testID="sandbox-limit-preview">
      <Text style={styles.label}>Стоимость по лимиту: {preview.notional} {market.quote}</Text>
      {preview.makerFee !== undefined && preview.takerFee !== undefined ? <>
        {(mode === 'GTC' || mode === 'POST_ONLY') && <Text style={styles.label}>Maker ({market.makerFeePercent}%): ≈ {preview.makerFee} {preview.feeAsset}</Text>}
        {mode !== 'POST_ONLY' && <Text style={styles.label}>Taker ({market.takerFeePercent}%): ≈ {preview.takerFee} {preview.feeAsset}</Text>}
        <Text style={styles.label}>Оценка при полном исполнении по лимитной цене. Фактическая комиссия зависит от сделок; неисполненный объём без комиссии.</Text>
      </> : <Text style={styles.label}>Тариф комиссии не получен от сервера.</Text>}
    </View>}
    <Button loading={busy} label={previous ? 'Проверить результат' : 'Отправить тестовую заявку'} onPress={() => void submit()} />
    {message ? <Text accessibilityRole="alert" accessibilityLiveRegion="polite" style={styles.label}>{message}</Text> : null}
  </View>;
}

const styles = StyleSheet.create({
  form: { gap: spacing.sm }, sides: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  title: { ...typography.heading, color: colors.textPrimary }, label: { ...typography.body, color: colors.textPrimary },
  input: { ...typography.body, color: colors.textPrimary, borderWidth: 1, borderColor: colors.border,
    borderRadius: 8, minHeight: 48, paddingHorizontal: spacing.md },
});
