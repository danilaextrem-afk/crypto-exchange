import { Pressable, StyleSheet, Switch, Text, View } from 'react-native';
import { conditionLabel } from '../services/priceAlertService';
import { alertsTheme as t } from '../theme';
import type { PriceAlertViewItem } from '../types/priceAlert';
import { formatDateTime, formatMoney } from '../utils/format';
import { CoinLogo } from './CoinLogo';

interface Props {
  item: PriceAlertViewItem;
  onToggle: (enabled: boolean) => void;
  onEdit: () => void;
  onDelete: () => void;
  onPress?: () => void;
}

function statusInfo(item: PriceAlertViewItem): { text: string; color: string } {
  const { alert, currentPrice } = item;
  if (!alert.enabled) return { text: 'Выключено', color: t.colors.textMuted };
  if (alert.status === 'triggered') {
    const when = alert.triggeredAt ? formatDateTime(alert.triggeredAt) : '';
    const price = alert.triggeredPrice !== null ? ` при ${formatMoney(alert.triggeredPrice, alert.currency)}` : '';
    const note = alert.notifiedAt === null ? ' · без уведомления' : '';
    return { text: `Сработало ${when}${price}${note}`, color: t.colors.gain };
  }
  if (currentPrice === null) return { text: 'Ждёт данных о цене', color: t.colors.warning };
  return { text: 'Ждёт условия', color: t.colors.accent };
}

export function PriceAlertItem({ item, onToggle, onEdit, onDelete, onPress }: Props) {
  const { alert, currentPrice } = item;
  const status = statusInfo(item);

  return (
    <View style={[styles.card, !alert.enabled && styles.cardOff]}>
      <View style={styles.top}>
        <Pressable
          onPress={onPress}
          disabled={!onPress}
          style={styles.coin}
          accessibilityRole={onPress ? 'button' : undefined}
          accessibilityLabel={`${alert.name}, ${alert.symbol}`}
        >
          <CoinLogo uri={alert.image} symbol={alert.symbol} />
          <View style={styles.names}>
            <Text style={styles.name} numberOfLines={1}>{alert.name}</Text>
            <Text style={styles.symbol}>{alert.symbol.toUpperCase()}</Text>
          </View>
        </Pressable>
        <Switch
          value={alert.enabled}
          onValueChange={onToggle}
          trackColor={{ false: t.colors.border, true: t.colors.accent }}
          thumbColor="#FFFFFF"
          accessibilityLabel={`Оповещение ${alert.symbol}: ${alert.enabled ? 'включено' : 'выключено'}`}
        />
      </View>

      <View style={styles.prices}>
        <View style={styles.priceCol}>
          <Text style={styles.label}>Условие</Text>
          <Text style={styles.value} numberOfLines={1}>
            {conditionLabel(alert.condition)} {formatMoney(alert.targetPrice, alert.currency)}
            {alert.changePercent !== null && alert.changePercent !== undefined && alert.basePrice !== null && alert.basePrice !== undefined ? ` (${alert.condition === 'above' ? '+' : '−'}${alert.changePercent}% от ${formatMoney(alert.basePrice, alert.currency)})` : ''}
          </Text>
        </View>
        <View style={styles.priceCol}>
          <Text style={styles.label}>Сейчас</Text>
          <Text style={styles.value} numberOfLines={1}>
            {currentPrice === null ? '—' : formatMoney(currentPrice, alert.currency)}
          </Text>
        </View>
      </View>

      <Text style={[styles.status, { color: status.color }]}>{status.text}</Text>

      <View style={styles.actions}>
        <Pressable onPress={onEdit} hitSlop={8} accessibilityRole="button" style={styles.action}>
          <Text style={styles.actionText}>Изменить</Text>
        </Pressable>
        <Pressable onPress={onDelete} hitSlop={8} accessibilityRole="button" style={styles.action}>
          <Text style={[styles.actionText, { color: t.colors.loss }]}>Удалить</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: t.colors.surface,
    borderRadius: t.radius.md,
    borderWidth: 1,
    borderColor: t.colors.border,
    padding: t.spacing.md,
    marginBottom: t.spacing.md,
  },
  cardOff: { opacity: 0.75 },
  top: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  coin: { flexDirection: 'row', alignItems: 'center', flex: 1, marginRight: t.spacing.md },
  names: { marginLeft: t.spacing.md, flex: 1 },
  name: { color: t.colors.text, fontSize: 16, fontWeight: '600' },
  symbol: { color: t.colors.textMuted, fontSize: 13, marginTop: 2 },
  prices: {
    flexDirection: 'row',
    marginTop: t.spacing.md,
    paddingTop: t.spacing.md,
    borderTopWidth: 1,
    borderTopColor: t.colors.border,
  },
  priceCol: { flex: 1 },
  label: { color: t.colors.textMuted, fontSize: 11 },
  value: { color: t.colors.text, fontSize: 15, fontWeight: '500', marginTop: 2 },
  status: { fontSize: 13, marginTop: t.spacing.md },
  actions: { flexDirection: 'row', justifyContent: 'flex-end', marginTop: t.spacing.sm },
  action: { paddingVertical: t.spacing.xs, paddingHorizontal: t.spacing.md },
  actionText: { color: t.colors.accent, fontSize: 14, fontWeight: '500' },
});
