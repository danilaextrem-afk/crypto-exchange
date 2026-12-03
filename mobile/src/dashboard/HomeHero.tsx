import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { useFocusEffect } from 'expo-router';
import { useCallback, useRef } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { api } from '../api/runtime';
import { useAuth, useSettings } from '../auth/AuthProvider';
import { BalanceAmount } from '../ui/BalanceAmount';
import { colors, elevation, numeric, radius, spacing, typography } from '../theme';
import { formatDecimal, formatSigned, formatSignedPercent, signOf } from '../trading/format';
import { useRemote } from '../trading/hooks';
import { ValueHistoryCard } from '../trading/ValueHistoryCard';
import { tapHaptic } from '../ui/motion';

type IconName = keyof typeof MaterialIcons.glyphMap;

export interface HeroAction {
  readonly key: string;
  readonly label: string;
  readonly icon: IconName;
  readonly onPress?: () => void;
}

export function HomeHero({
  onOpenPortfolio,
  onOpenProfile,
  onOpenSupport,
  onOpenNotifications,
  unread,
  actions,
}: {
  onOpenPortfolio: () => void;
  onOpenProfile: () => void;
  onOpenSupport: () => void;
  onOpenNotifications: () => void;
  unread: number;
  actions: readonly HeroAction[];
}) {
  const { state } = useAuth();
  const hidden = useSettings().hideBalances;
  const portfolio = useRemote(() => api.portfolio(), []);
  const { reload } = portfolio;
  const firstFocus = useRef(true);
  useFocusEffect(
    useCallback(() => {
      if (firstFocus.current) {
        firstFocus.current = false;
        return;
      }
      void reload();
    }, [reload]),
  );
  const p = portfolio.data;
  const pnl = p?.totals.totalPnl ?? null;
  const direction = signOf(pnl);
  const retryPending = useRef(false);
  const balanceLoading = portfolio.loading || portfolio.refreshing;
  const balanceFailed = p === null && portfolio.error !== null && !balanceLoading;
  const primary = actions.find((action) => action.key === 'trade' && action.onPress !== undefined);
  const secondary = actions.filter((action) => action.key !== 'trade' && action.onPress !== undefined);
  const retryBalance = () => {
    if (retryPending.current || balanceLoading) return;
    retryPending.current = true;
    void reload().finally(() => { retryPending.current = false; });
  };
  const name = state.status === 'signedIn' ? state.user.displayName : '';
  const initial = (name[0] ?? 'V').toUpperCase();

  return (
    <View style={styles.hero}>
      <View style={styles.topRow}>
        <Pressable accessibilityRole="button" accessibilityLabel={`Профиль${name ? `: ${name}` : ''}`} onPress={onOpenProfile} style={({ pressed }) => [styles.avatar, pressed && styles.pressed]}>
          <Text style={styles.avatarText}>{initial}</Text>
        </Pressable>
        <View style={styles.topRight}>
          <Circle icon="notifications-none" label={unread > 0 ? `Уведомления, непрочитанных: ${unread}` : 'Уведомления'} onPress={onOpenNotifications} badge={unread} />
          <Circle icon="headset-mic" label="Поддержка" onPress={onOpenSupport} />
        </View>
      </View>

      <View style={styles.account}>
        <View style={styles.body}>
          <View style={styles.accountHeader}>
            <Text accessibilityRole="header" style={[typography.bodyStrong, styles.ink, styles.accountTitle]}>
              Демо-счёт{p !== null ? ` (${p.quoteAsset})` : ''}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Открыть портфель"
              onPress={onOpenPortfolio}
              style={({ pressed }) => [styles.portfolioLink, pressed && styles.pressed]}
            >
              <Text style={[typography.bodyStrong, styles.portfolioText]}>Портфель</Text>
              <MaterialIcons name="chevron-right" size={20} color={colors.textPrimary} />
            </Pressable>
          </View>
          {p === null ? (
            <View style={styles.balanceStatus}>
              <Text accessibilityLiveRegion="polite" style={[typography.body, styles.inkMuted]}>
                {balanceFailed ? 'Не удалось загрузить баланс' : 'Загружаем баланс…'}
              </Text>
              {balanceFailed ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={retryBalance}
                  style={({ pressed }) => [styles.retry, pressed && styles.pressed]}
                >
                  <MaterialIcons name="refresh" size={19} color={colors.accent} />
                  <Text style={[typography.bodyStrong, styles.retryText]}>Повторить загрузку</Text>
                </Pressable>
              ) : <ActivityIndicator color={colors.accent} />}
            </View>
          ) : (
            <BalanceAmount hidden={hidden} value={p.totals.equity === null ? '—' : formatDecimal(p.totals.equity, 2, 2)} />
          )}
          {p !== null && pnl !== null ? (
            <View style={styles.changePill} accessibilityLabel={hidden ? 'Доходность скрыта' : `С начала: ${formatSignedPercent(p.totals.totalPnlPercent)}`}>
              <Text style={[typography.caption, numeric, styles.changeText, { color: hidden ? colors.textSecondary : direction > 0 ? colors.positive : direction < 0 ? colors.negative : colors.textSecondary }]}>{hidden ? '••••' : formatSignedPercent(p.totals.totalPnlPercent)}</Text>
            </View>
          ) : null}

          {p !== null && pnl !== null && !hidden ? (
            <Text style={[typography.caption, numeric, styles.inkMuted]}>
              {formatSigned(pnl)} {p.quoteAsset} за всё время
            </Text>
          ) : null}
        </View>
        {p !== null ? <ValueHistoryCard hidden={hidden} quoteAsset={p.quoteAsset} compact /> : null}
      </View>
      <View style={styles.actions}>
        {primary ? <ActionButton action={primary} primary /> : null}
        {secondary.filter((_, index) => index % 2 === 0).map((action, row) => (
          <View key={action.key} style={styles.actionRow}>
            <ActionButton action={action} />
            {secondary[row * 2 + 1] ? <ActionButton action={secondary[row * 2 + 1]} /> : null}
          </View>
        ))}
      </View>
    </View>
  );
}

function ActionButton({ action, primary = false }: { action: HeroAction; primary?: boolean }) {
  const ink = primary ? colors.textOnAccent : colors.textPrimary;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={action.label}
      onPressIn={() => tapHaptic('light')}
      onPress={action.onPress}
      style={({ pressed }) => [styles.action, primary && styles.actionTrade, pressed && styles.pressed]}
    >
      <MaterialIcons name={action.icon} size={21} color={ink} />
      <Text style={[typography.bodyStrong, styles.actionText, { color: ink }]}>{action.label}</Text>
      {primary ? <MaterialIcons name="arrow-forward" size={20} color={ink} /> : null}
    </Pressable>
  );
}

function Circle({ icon, label, onPress, badge = 0, size = 46 }: { icon: IconName; label: string; onPress?: () => void; badge?: number; size?: number }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={onPress === undefined}
      onPressIn={() => tapHaptic('light')}
      onPress={onPress}
      hitSlop={4}
      style={({ pressed }) => [styles.circle, { width: size, height: size, borderRadius: size / 2 }, pressed && styles.circlePressed]}
    >
      <MaterialIcons name={icon} size={21} color={colors.textPrimary} />
      {badge > 0 ? (
        <View style={styles.badge}>
          <Text style={styles.badgeText}>{badge > 99 ? '99+' : badge}</Text>
        </View>
      ) : null}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  hero: { backgroundColor: colors.background, paddingHorizontal: spacing.lg, paddingTop: spacing.md, paddingBottom: spacing.lg, gap: spacing.lg },
  pressed: { opacity: 0.75 },
  topRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  topRight: { flexDirection: 'row', gap: spacing.sm },
  avatar: { width: 54, height: 54, borderRadius: 27, backgroundColor: colors.surface, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: colors.hairlineStrong },
  avatarText: { color: colors.textPrimary, fontSize: 22, fontWeight: '800' },
  account: { padding: spacing.lg, gap: spacing.lg, borderRadius: radius.xxl, backgroundColor: colors.surfaceSunken, borderWidth: 1, borderColor: colors.hairlineStrong, boxShadow: elevation.panel },
  body: { gap: spacing.sm },
  accountHeader: { minHeight: 48, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm },
  accountTitle: { minWidth: 0, flex: 1 },
  portfolioLink: { minHeight: 48, maxWidth: '55%', flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: spacing.xxs, paddingHorizontal: spacing.sm, borderRadius: radius.md, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.hairlineStrong },
  portfolioText: { flexShrink: 1, color: colors.textPrimary },
  balanceStatus: { alignItems: 'flex-start', gap: spacing.sm },
  retry: { minHeight: 48, maxWidth: '100%', flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingHorizontal: spacing.md, borderRadius: radius.md, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.accentBorder },
  retryText: { flexShrink: 1, color: colors.accent },
  ink: { color: colors.textPrimary },
  inkMuted: { color: colors.textSecondary },
  changePill: { alignSelf: 'flex-start', backgroundColor: colors.surfaceHigh, borderRadius: radius.pill, paddingHorizontal: spacing.md, paddingVertical: 5, marginTop: spacing.xs },
  changeText: { fontWeight: '700' },
  actions: { gap: spacing.sm },
  actionRow: { flexDirection: 'row', gap: spacing.sm },
  action: { flex: 1, minWidth: 0, minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingHorizontal: spacing.md, paddingVertical: spacing.xs, borderRadius: radius.md, borderWidth: 1, borderColor: colors.hairlineStrong, backgroundColor: colors.surface },
  actionTrade: { flex: 0, minHeight: 54, backgroundColor: colors.accent, borderColor: colors.accent },
  actionText: { flex: 1, minWidth: 0 },
  circle: { alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: colors.hairlineStrong, backgroundColor: colors.surface },
  circlePressed: { backgroundColor: colors.surfaceHigh, transform: [{ scale: 0.95 }] },
  badge: { position: 'absolute', top: -3, right: -3, minWidth: 18, height: 18, borderRadius: 9, paddingHorizontal: 4, backgroundColor: colors.accent, alignItems: 'center', justifyContent: 'center' },
  badgeText: { color: colors.textOnAccent, fontSize: 10, fontWeight: '800' },
});
