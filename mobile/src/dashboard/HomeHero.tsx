import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { useFocusEffect } from 'expo-router';
import { useCallback, useRef } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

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
          <View style={styles.balanceCol}>
            {/* «Демо-счёт» is the name of the account everywhere in VeltriX (also on the site). */}
            <Pressable accessibilityRole="button" accessibilityLabel="Открыть портфель" onPress={onOpenPortfolio} style={({ pressed }) => [styles.balanceBlock, pressed && styles.pressed]}>
              <Text style={[typography.bodyStrong, styles.ink]}>Демо-счёт{p !== null ? ` (${p.quoteAsset})` : ''}</Text>
              {p === null ? (
                <Text style={[typography.body, styles.inkMuted]}>{portfolio.error !== null ? 'Не загрузился — нажмите' : 'Загружаем…'}</Text>
              ) : (
                <BalanceAmount hidden={hidden} value={p.totals.equity === null ? '—' : formatDecimal(p.totals.equity, 2, 2)} />
              )}
              {p !== null && pnl !== null ? (
                <View style={styles.changePill} accessibilityLabel={hidden ? 'Доходность скрыта' : `С начала: ${formatSignedPercent(p.totals.totalPnlPercent)}`}>
                  <Text style={[typography.caption, numeric, styles.changeText, { color: hidden ? colors.textSecondary : direction > 0 ? colors.positive : direction < 0 ? colors.negative : colors.textSecondary }]}>{hidden ? '••••' : formatSignedPercent(p.totals.totalPnlPercent)}</Text>
                </View>
              ) : null}
            </Pressable>
          </View>

          {p !== null && pnl !== null && !hidden ? (
            <Text style={[typography.caption, numeric, styles.inkMuted]}>
              {formatSigned(pnl)} {p.quoteAsset} за всё время
            </Text>
          ) : null}
        </View>
        {p !== null ? <ValueHistoryCard hidden={hidden} quoteAsset={p.quoteAsset} compact /> : null}
      </View>
      <View style={styles.actions}>
        {actions.filter((action) => action.onPress !== undefined).map((action) => (
          <Pressable
            key={action.key}
            accessibilityRole="button"
            accessibilityLabel={action.label}
            onPressIn={() => tapHaptic('light')}
            onPress={action.onPress}
            style={({ pressed }) => [styles.action, action.key === 'trade' && styles.actionTrade, pressed && styles.pressed]}
          >
            <MaterialIcons name={action.icon} size={21} color={action.key === 'trade' ? colors.textOnAccent : colors.textPrimary} />
            <Text style={[typography.caption, styles.actionText, action.key === 'trade' && styles.actionTradeText]}>{action.label}</Text>
          </Pressable>
        ))}
      </View>
    </View>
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
  balanceCol: { alignSelf: 'stretch' },
  balanceBlock: { gap: spacing.xs },
  ink: { color: colors.textPrimary },
  inkMuted: { color: colors.textSecondary },
  changePill: { alignSelf: 'flex-start', backgroundColor: colors.surfaceHigh, borderRadius: radius.pill, paddingHorizontal: spacing.md, paddingVertical: 5, marginTop: spacing.xs },
  changeText: { fontWeight: '700' },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  action: { flexGrow: 1, flexBasis: '28%', minWidth: 88, minHeight: 58, alignItems: 'center', justifyContent: 'center', padding: spacing.xs, gap: 4, borderRadius: radius.md, borderWidth: 1, borderColor: colors.hairline },
  actionTrade: { backgroundColor: colors.accent, borderColor: colors.accent },
  actionText: { color: colors.textPrimary, fontWeight: '700', textAlign: 'center' },
  actionTradeText: { color: colors.textOnAccent },
  circle: { alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: colors.hairlineStrong, backgroundColor: colors.surface },
  circlePressed: { backgroundColor: colors.surfaceHigh, transform: [{ scale: 0.95 }] },
  badge: { position: 'absolute', top: -3, right: -3, minWidth: 18, height: 18, borderRadius: 9, paddingHorizontal: 4, backgroundColor: colors.accent, alignItems: 'center', justifyContent: 'center' },
  badgeText: { color: colors.textOnAccent, fontSize: 10, fontWeight: '800' },
});
