import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { describeError } from '../api/client';
import type { DemoOrder } from '../api/contracts';
import { orderTypeLabel } from './conditionalForm';
import { colors, numeric, radius, spacing, typography } from '../theme';
import { Banner, Card, Pill } from '../ui/kit';
import { tapHaptic } from '../ui/motion';
import { formatAsset, formatDecimal } from './format';
import { STATUS_LABEL } from './orderLabels';
import { showAlert } from '../ui/dialog';

interface Props {
  readonly orders: readonly DemoOrder[];
  readonly onCancel: (order: DemoOrder) => Promise<void>;
  /** Asks before cancelling (the «confirm orders» setting). */
  readonly confirm: boolean;
}

/**
 * Open DEMO limit orders of the pair: price, filled part, what is reserved, and a Cancel button.
 * Cancel is reversible in effect (place the order again), so it is confirmed only when the user
 * asked to confirm orders; the row answers at once («Отменяем…»).
 */
export function OpenOrdersCard({ orders, onCancel, confirm }: Props) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const cancel = async (order: DemoOrder) => {
    setBusy(order.orderId);
    setError(null);
    try {
      await onCancel(order);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(null);
    }
  };

  const ask = (order: DemoOrder) => {
    tapHaptic();
    if (!confirm) {
      void cancel(order);
      return;
    }
    showAlert('Отменить заявку?', `${orderTypeLabel(order)}: ${order.side === 'BUY' ? 'покупка' : 'продажа'} ${formatDecimal(order.remainingQuantity)} ${order.baseAsset}${order.triggered === false ? ` при цене ${formatDecimal(order.stopPrice ?? null, 2)}` : ` по ${formatDecimal(order.limitPrice, 2)}`}.${order.ocoGroupId ? ' Вторая заявка OCO тоже отменится.' : ''} Резерв вернётся на счёт.`, [
      { text: 'Оставить', style: 'cancel' },
      { text: 'Отменить заявку', style: 'destructive', onPress: () => void cancel(order) },
    ]);
  };

  return (
    <Card style={styles.card}>
      {orders.map((order, i) => {
        const filled = Number(order.filledQuantity);
        const total = Number(order.requestedQuantity);
        const progress = total > 0 ? Math.min(1, filled / total) : 0;
        const buy = order.side === 'BUY';
        return (
          <View key={order.orderId} style={[styles.row, i > 0 && styles.divider]}>
            <View style={styles.main}>
              <View style={styles.inline}>
                <Pill label={buy ? 'Покупка' : 'Продажа'} tone={buy ? 'positive' : 'negative'} />
                <Text style={[typography.bodyStrong, numeric, styles.text]}>{formatDecimal(order.triggered === false ? (order.stopPrice ?? null) : order.limitPrice, 2, 2)}</Text>
              </View>
              {order.type !== 'LIMIT' || order.ocoGroupId ? <Text style={[typography.caption, styles.kind]}>{orderTypeLabel(order)}</Text> : null}
              <Text style={[typography.caption, numeric, styles.muted]}>
                {formatDecimal(order.filledQuantity)} / {formatAsset(order.requestedQuantity, order.baseAsset)} · {STATUS_LABEL[order.status]}
              </Text>
              {/* Filled share: the bar says how far the order got without reading two numbers. */}
              <View style={styles.track} accessibilityElementsHidden importantForAccessibility="no">
                <View style={[styles.fill, { width: `${progress * 100}%`, backgroundColor: buy ? colors.positive : colors.negative }]} />
              </View>
              <Text style={[typography.caption, numeric, styles.muted]}>
                Резерв {formatDecimal(order.lockedAmount, order.lockedAsset === order.quoteAsset ? 4 : 8)} {order.lockedAsset}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Отменить заявку: ${buy ? 'покупка' : 'продажа'} по ${formatDecimal(order.triggered === false ? (order.stopPrice ?? null) : order.limitPrice, 2)}`}
              onPress={() => ask(order)}
              disabled={busy !== null}
              style={({ pressed }) => [styles.cancel, pressed && styles.cancelPressed]}
            >
              <Text style={[typography.caption, styles.cancelText]}>{busy === order.orderId ? 'Отменяем…' : 'Отменить'}</Text>
            </Pressable>
          </View>
        );
      })}
      {error !== null ? <Banner tone="error" title="Заявка не отменена" message={error} /> : null}
    </Card>
  );
}

const styles = StyleSheet.create({
  card: { gap: spacing.sm },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, paddingVertical: spacing.xs },
  divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border, paddingTop: spacing.sm },
  main: { flex: 1, gap: spacing.xs },
  inline: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  kind: { color: colors.accent },
  text: { color: colors.textPrimary },
  muted: { color: colors.textSecondary },
  track: { height: 3, borderRadius: 2, backgroundColor: colors.surfaceHigh, overflow: 'hidden' },
  fill: { height: 3, borderRadius: 2 },
  cancel: { minHeight: 44, minWidth: 96, paddingHorizontal: spacing.md, borderRadius: radius.md, borderWidth: 1, borderColor: colors.borderStrong, alignItems: 'center', justifyContent: 'center' },
  cancelPressed: { backgroundColor: colors.surfaceHigh, transform: [{ scale: 0.97 }] },
  cancelText: { color: colors.textPrimary, fontWeight: '600' },
});
