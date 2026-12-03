import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { useCallback, useEffect, useRef, useState } from 'react';
import { FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from 'react-native';

import { ApiError, describeError } from '../api/client';
import type { NotificationView } from '../api/contracts';
import { api } from '../api/runtime';
import { Button, EmptyState, ErrorState, LoadingState } from '../components';
import { colors, radius, spacing, typography } from '../theme';
import { formatDateTime } from '../trading/format';
import { useNotificationsBadge } from './NotificationsProvider';
import { readable } from '../ui/layout';

const ICON: Record<NotificationView['kind'], keyof typeof MaterialIcons.glyphMap> = {
  order_filled: 'swap-horiz',
  price_alert: 'notifications-active',
  security: 'security',
  system: 'info-outline',
};

export interface NotificationTarget {
  openOrder(orderId: string): void;
  openCoin(coinId: string): void;
  openSettings(): void;
}

/** Notification center: everything the server told the user, newest first, with "mark as read". */
export function NotificationsScreen({ target }: { target: NotificationTarget }) {
  const { refresh: refreshBadge } = useNotificationsBadge();
  const [bulkRead, setBulkRead] = useState<'idle' | 'pending' | 'failed' | 'confirmed'>('idle');
  const bulkInFlight = useRef(false);
  const [items, setItems] = useState<NotificationView[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [unread, setUnread] = useState(0);
  const [status, setStatus] = useState<'loading' | 'ready' | 'refreshing' | 'more' | 'error'>('loading');
  const [error, setError] = useState<ApiError | null>(null);

  const load = useCallback(async (mode: 'initial' | 'refresh' | 'more', before: string | null) => {
    setStatus(mode === 'initial' ? 'loading' : mode === 'refresh' ? 'refreshing' : 'more');
    try {
      const list = await api.notifications({ limit: 30, before });
      setItems((current) => (mode === 'more' ? [...current, ...list.items] : list.items));
      setCursor(list.nextCursor);
      setUnread(list.unreadCount);
      setStatus('ready');
      setError(null);
    } catch (e) {
      setError(e instanceof ApiError ? e : null);
      setStatus('error');
    }
  }, []);

  useEffect(() => {
    void load('initial', null);
  }, [load]);

  const markAll = async () => {
    if (bulkInFlight.current) return;
    bulkInFlight.current = true;
    setBulkRead('pending');
    try {
      const result = await api.markRead('all');
      setUnread(result.unreadCount);
      setItems((current) => current.map((n) => (n.readAt === null ? { ...n, readAt: Date.now() } : n)));
      setBulkRead(result.unreadCount === 0 ? 'confirmed' : 'idle');
      void refreshBadge();
    } catch {
      setBulkRead('failed');
    } finally {
      bulkInFlight.current = false;
    }
  };

  const open = (item: NotificationView) => {
    if (item.readAt === null) {
      setItems((current) => current.map((n) => (n.id === item.id ? { ...n, readAt: Date.now() } : n)));
      setUnread((u) => Math.max(0, u - 1));
      void api.markRead([item.id]).then(() => refreshBadge()).catch(() => undefined);
    }
    if (item.kind === 'order_filled' && item.data.orderId) target.openOrder(item.data.orderId);
    else if (item.kind === 'price_alert' && item.data.coinId) target.openCoin(item.data.coinId);
    else if (item.kind === 'security') target.openSettings();
  };

  if (status === 'loading') return <LoadingState message="Загружаем уведомления…" />;
  if (status === 'error' && items.length === 0) return <ErrorState message={describeError(error)} onRetry={() => void load('initial', null)} />;

  return (
    <FlatList
      data={items}
      keyExtractor={(item) => item.id}
      contentContainerStyle={[styles.list, readable]}
      refreshControl={<RefreshControl tintColor={colors.accent} refreshing={status === 'refreshing'} onRefresh={() => void load('refresh', null)} />}
      ListHeaderComponent={
        <View>
          {unread > 0 ? (
            <View style={styles.header}>
              <Text style={[typography.caption, styles.muted]}>Непрочитанных: {unread}</Text>
              <Button compact variant="secondary" loading={bulkRead === 'pending'}
                label={bulkRead === 'failed' ? 'Повторить отметку' : 'Прочитать все'}
                onPress={() => void markAll()} />
            </View>
          ) : null}
          {bulkRead === 'failed' && unread > 0 ? (
            <Text accessibilityRole="alert" style={[typography.body, styles.warning]}>
              Не удалось отметить уведомления прочитанными.
            </Text>
          ) : null}
          {bulkRead === 'confirmed' && unread === 0 ? (
            <Text accessibilityLiveRegion="polite" style={[typography.caption, styles.muted]}>Все уведомления прочитаны.</Text>
          ) : null}
        </View>
      }
      ListEmptyComponent={<EmptyState title="Пока тихо" message="Здесь появятся исполненные демо-заявки, сработавшие ценовые оповещения и события безопасности." />}
      ListFooterComponent={cursor !== null ? <Button label="Показать ещё" variant="secondary" loading={status === 'more'} onPress={() => void load('more', cursor)} style={styles.more} /> : null}
      renderItem={({ item }) => (
        <Pressable accessibilityRole="button" accessibilityLabel={`${item.title}. ${item.body}`} onPress={() => open(item)} style={({ pressed }) => [styles.item, item.readAt === null && styles.unread, pressed && styles.pressed]}>
          <View style={[styles.icon, item.readAt === null && styles.iconUnread]}>
            <MaterialIcons name={ICON[item.kind]} size={18} color={item.readAt === null ? colors.textOnAccent : colors.textSecondary} />
          </View>
          <View style={styles.flex}>
            <Text style={[typography.bodyStrong, styles.text]}>{item.title}</Text>
            <Text style={[typography.caption, styles.muted]}>{item.body}</Text>
            <Text style={[typography.caption, styles.faint]}>{formatDateTime(item.createdAt)}</Text>
          </View>
        </Pressable>
      )}
    />
  );
}

const styles = StyleSheet.create({
  list: { padding: spacing.lg, gap: spacing.sm, paddingBottom: spacing.xxxl },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: spacing.sm },
  flex: { flex: 1, gap: 2 },
  text: { color: colors.textPrimary },
  warning: { color: colors.warning },
  muted: { color: colors.textSecondary },
  faint: { color: colors.textTertiary, marginTop: spacing.xs },
  item: { flexDirection: 'row', gap: spacing.md, padding: spacing.md, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface },
  unread: { borderColor: colors.accentBorder },
  pressed: { opacity: 0.75 },
  icon: { width: 34, height: 34, borderRadius: radius.pill, backgroundColor: colors.surfaceHigh, alignItems: 'center', justifyContent: 'center' },
  iconUnread: { backgroundColor: colors.accent },
  more: { marginTop: spacing.md },
});
