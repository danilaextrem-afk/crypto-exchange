import { useCallback, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Linking,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { ErrorState, LoadingState } from '../components';
import { PriceAlertForm } from './components/PriceAlertForm';
import type { CoinSearchProvider } from './components/PriceAlertForm';
import { PriceAlertItem } from './components/PriceAlertItem';
import { usePriceAlerts } from './hooks/usePriceAlerts';
import { alertsTheme as t } from './theme';
import type { CoinOption, PriceAlert, PriceAlertViewItem } from './types/priceAlert';
import { formatTime } from './utils/format';
import { readable } from '../ui/layout';
import { showAlert } from '../ui/dialog';

export interface PriceAlertsScreenProps {
  /** Валюта CoinGecko для новых оповещений. По умолчанию 'usd'. */
  vsCurrency?: string;
  /** Интервал проверки в мс, пока приложение активно (минимум 30 000). По умолчанию 60 000. */
  intervalMs?: number;
  /** Нажатие на монету: откройте страницу монеты в вашей навигации. */
  onCoinPress?: (coinId: string) => void;
  /** Свой источник списка монет (например, уже загруженный рынок). */
  searchCoins?: CoinSearchProvider;
  /** Заголовок внутри экрана. Отключите, если заголовок даёт навигация. */
  showTitle?: boolean;
  /** Открыть форму нового оповещения с уже выбранной монетой (переход со страницы монеты). */
  initialCoin?: CoinOption | undefined;
}

export default function PriceAlertsScreen({
  vsCurrency = 'usd',
  intervalMs,
  onCoinPress,
  searchCoins,
  showTitle = true,
  initialCoin,
}: PriceAlertsScreenProps) {
  const pa = usePriceAlerts({ vsCurrency, intervalMs });
  const [formVisible, setFormVisible] = useState(initialCoin !== undefined);
  const [editing, setEditing] = useState<PriceAlert | null>(null);

  const openAdd = useCallback(() => {
    setEditing(null);
    setFormVisible(true);
  }, []);

  const openEdit = useCallback((alert: PriceAlert) => {
    setEditing(alert);
    setFormVisible(true);
  }, []);

  const confirmDelete = useCallback(
    (alert: PriceAlert) => {
      showAlert('Удалить оповещение?', `${alert.name} (${alert.symbol.toUpperCase()}) будет удалено.`, [
        { text: 'Отмена', style: 'cancel' },
        { text: 'Удалить', style: 'destructive', onPress: () => void pa.removeAlert(alert.id) },
      ]);
    },
    [pa],
  );

  const handleAdd = useCallback(
    async (input: Parameters<typeof pa.addAlert>[0]) => {
      await pa.addAlert(input);
      // Запрашиваем разрешение в момент создания первого оповещения, когда понятно, зачем оно нужно.
      if (pa.permission === 'undetermined') void pa.requestPermission();
    },
    [pa],
  );

  const hasAlerts = pa.items.length > 0;
  const refreshing = pa.checkStatus === 'loading' && hasAlerts;

  const renderItem = useCallback(
    ({ item }: { item: PriceAlertViewItem }) => (
      <PriceAlertItem
        item={item}
        onToggle={(enabled) => void pa.setAlertEnabled(item.alert.id, enabled)}
        onEdit={() => openEdit(item.alert)}
        onDelete={() => confirmDelete(item.alert)}
        onPress={onCoinPress ? () => onCoinPress(item.alert.coinId) : undefined}
      />
    ),
    [pa, openEdit, confirmDelete, onCoinPress],
  );

  const header = (
    <View>
      {showTitle ? <Text style={styles.title}>Ценовые оповещения</Text> : null}

      <View style={styles.info}>
        <Text style={styles.infoText}>
          Цены проверяет сервер VeltriX примерно раз в {Math.round(pa.intervalMs / 1000)} с по данным CoinGecko — и когда
          приложение закрыто. Сработавшие оповещения появляются в центре уведомлений; системное уведомление
          на телефоне показывается, пока приложение открыто.
        </Text>
        <View style={styles.infoMeta}>
          {pa.checkStatus === 'loading' ? <ActivityIndicator size="small" color={t.colors.accent} /> : null}
          <Text style={styles.infoMetaText}>
            {pa.lastChecked ? `Последняя проверка: ${formatTime(pa.lastChecked)}` : 'Проверок ещё не было'}
          </Text>
        </View>
      </View>

      {hasAlerts && pa.permission === 'denied' ? (
        <View style={styles.banner}>
          <Text style={styles.bannerText}>
            Системные уведомления запрещены. Срабатывания будут видны в центре уведомлений VeltriX.
          </Text>
          <Pressable onPress={() => void Linking.openSettings()} accessibilityRole="button" hitSlop={8}>
            <Text style={styles.bannerAction}>Настройки</Text>
          </Pressable>
        </View>
      ) : null}

      {hasAlerts && pa.permission === 'undetermined' ? (
        <View style={styles.banner}>
          <Text style={styles.bannerText}>Разрешите уведомления, чтобы получать сигналы о цене.</Text>
          <Pressable onPress={() => void pa.requestPermission()} accessibilityRole="button" hitSlop={8}>
            <Text style={styles.bannerAction}>Разрешить</Text>
          </Pressable>
        </View>
      ) : null}

      {pa.checkError && hasAlerts ? (
        <View style={styles.banner}>
          <Text style={styles.bannerText}>{pa.checkError} Список не обновлён; на сервере оповещения продолжают проверяться.</Text>
          <Pressable onPress={() => void pa.checkNow({ force: true })} accessibilityRole="button" hitSlop={8}>
            <Text style={styles.bannerAction}>Повторить</Text>
          </Pressable>
        </View>
      ) : null}

      {pa.migrationNotice ? (
        <View style={styles.banner}>
          <Text style={styles.bannerText}>{pa.migrationNotice}</Text>
        </View>
      ) : null}

      {pa.storageError ? (
        <View style={styles.banner}>
          <Text style={styles.bannerText}>{pa.storageError}</Text>
        </View>
      ) : null}
    </View>
  );

  const empty = !pa.isLoaded || pa.checkStatus === 'loading' ? (
    <LoadingState message="Загружаем оповещения…" rows={1} />
  ) : pa.checkStatus === 'error' ? (
    <ErrorState title="Не удалось загрузить оповещения" message={pa.checkError ?? 'Проверьте соединение.'}
      retryLabel="Повторить загрузку оповещений" onRetry={() => void pa.checkNow({ force: true })} />
  ) : (
    <View style={styles.center}>
      <Text style={styles.emptyTitle}>Оповещений пока нет</Text>
      <Text style={styles.emptyText}>
        Выберите монету, задайте цену и условие «выше» или «ниже» — приложение сообщит, когда цена дойдёт до порога.
      </Text>
      <Pressable style={styles.emptyButton} onPress={openAdd} accessibilityRole="button">
        <Text style={styles.emptyButtonText}>Создать оповещение</Text>
      </Pressable>
    </View>
  );

  return (
    <View style={styles.container}>
      <FlatList
        data={pa.items}
        keyExtractor={(item) => item.alert.id}
        renderItem={renderItem}
        ListHeaderComponent={header}
        ListEmptyComponent={empty}
        contentContainerStyle={[styles.content, readable]}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void pa.checkNow({ force: true })}
            tintColor={t.colors.accent}
            colors={[t.colors.accent]}
          />
        }
      />

      {hasAlerts ? (
        <Pressable style={styles.fab} onPress={openAdd} accessibilityRole="button" accessibilityLabel="Добавить оповещение">
          <Text style={styles.fabText}>+ Добавить</Text>
        </Pressable>
      ) : null}

      <PriceAlertForm
        visible={formVisible}
        editing={editing}
        currency={pa.vsCurrency}
        existing={pa.alerts}
        onClose={() => setFormVisible(false)}
        onAdd={handleAdd}
        onUpdate={pa.updateAlert}
        searchProvider={searchCoins}
        initialCoin={initialCoin ?? null}
      />
    </View>
  );
}

export { PriceAlertsScreen };

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: t.colors.background },
  content: { padding: t.spacing.lg, paddingBottom: 96, flexGrow: 1 },
  title: { color: t.colors.text, fontSize: 26, fontWeight: '700', marginBottom: t.spacing.lg },
  info: {
    backgroundColor: t.colors.surface,
    borderRadius: t.radius.md,
    borderWidth: 1,
    borderColor: t.colors.border,
    padding: t.spacing.md,
    marginBottom: t.spacing.md,
  },
  infoText: { color: t.colors.textMuted, fontSize: 13, lineHeight: 18 },
  infoMeta: { flexDirection: 'row', alignItems: 'center', marginTop: t.spacing.sm, minHeight: 20 },
  infoMetaText: { color: t.colors.text, fontSize: 12, marginLeft: t.spacing.sm },
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: t.colors.surfaceRaised,
    borderRadius: t.radius.md,
    borderWidth: 1,
    borderColor: t.colors.warning,
    padding: t.spacing.md,
    marginBottom: t.spacing.md,
  },
  bannerText: { flex: 1, color: t.colors.text, fontSize: 13, marginRight: t.spacing.md },
  bannerAction: { color: t.colors.accent, fontSize: 14, fontWeight: '600' },
  center: { alignItems: 'center', paddingVertical: 40, paddingHorizontal: t.spacing.lg },
  emptyTitle: { color: t.colors.text, fontSize: 18, fontWeight: '600' },
  emptyText: { color: t.colors.textMuted, fontSize: 14, textAlign: 'center', marginTop: t.spacing.sm, lineHeight: 20 },
  emptyButton: {
    backgroundColor: t.colors.accent,
    borderRadius: t.radius.md,
    paddingVertical: 14,
    paddingHorizontal: t.spacing.xl,
    marginTop: t.spacing.xl,
  },
  emptyButtonText: { color: t.colors.onAccent, fontSize: 16, fontWeight: '700' },
  fab: {
    position: 'absolute',
    right: t.spacing.lg,
    bottom: t.spacing.xl,
    backgroundColor: t.colors.accent,
    borderRadius: 28,
    paddingVertical: 14,
    paddingHorizontal: t.spacing.xl,
    elevation: 4,
  },
  fabText: { color: t.colors.onAccent, fontSize: 16, fontWeight: '700' },
});
