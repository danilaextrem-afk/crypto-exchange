import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { useFocusEffect } from 'expo-router';
import { useCallback, useRef } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { api } from '../api/runtime';
import { useAuth, useSettings } from '../auth/AuthProvider';
import { colors, numeric, radius, spacing, typography } from '../theme';
import { formatDecimal, formatSigned, formatSignedPercent, signOf } from '../trading/format';
import { useRemote } from '../trading/hooks';
import { tapHaptic } from '../ui/motion';

type IconName = keyof typeof MaterialIcons.glyphMap;

export interface HeroAction {
  readonly key: string;
  readonly label: string;
  readonly icon: IconName;
  readonly onPress?: () => void;
}

/**
 * Phone home (design v3, the owner's reference): the whole top of the screen is a soft lime sheet.
 * Avatar and chat on top; the DEMO balance in huge black figures with its change in a black pill;
 * the result as a bent black «PnL» badge; the shortcuts as outlined circles along an arc on the
 * right; two hatched ovals as the only decoration. The coin list follows on a black sheet.
 */
export function HomeHero({
  onOpenPortfolio,
  onOpenProfile,
  onOpenAssistant,
  onOpenNotifications,
  unread,
  actions,
}: {
  onOpenPortfolio: () => void;
  onOpenProfile: () => void;
  onOpenAssistant: () => void;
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
  const up = signOf(pnl) >= 0;
  const name = state.status === 'signedIn' ? state.user.displayName : '';
  const initial = (name[0] ?? 'V').toUpperCase();

  return (
    <View style={styles.hero}>
      <Hatch style={styles.hatchTop} />
      <Hatch style={styles.hatchBottom} />

      <View style={styles.topRow}>
        <Pressable accessibilityRole="button" accessibilityLabel={`Профиль${name ? `: ${name}` : ''}`} onPress={onOpenProfile} style={({ pressed }) => [styles.avatar, pressed && styles.pressed]}>
          <Text style={styles.avatarText}>{initial}</Text>
        </Pressable>
        <View style={styles.topRight}>
          <Circle icon="notifications-none" label={unread > 0 ? `Уведомления, непрочитанных: ${unread}` : 'Уведомления'} onPress={onOpenNotifications} badge={unread} />
          <Circle icon="chat-bubble-outline" label="AI Assistant" onPress={onOpenAssistant} />
        </View>
      </View>

      <View style={styles.body}>
        <View style={styles.balanceCol}>
          {/* «Демо-счёт» is the name of the account everywhere in VeltriX (also on the site). */}
          <Pressable accessibilityRole="button" accessibilityLabel="Открыть портфель" onPress={onOpenPortfolio} style={({ pressed }) => [styles.balanceBlock, pressed && styles.pressed]}>
            <Text style={[typography.bodyStrong, styles.ink]}>Демо-счёт{p !== null ? ` (${p.quoteAsset})` : ''}</Text>
            {p === null ? (
              <Text style={[typography.body, styles.inkMuted]}>{portfolio.error !== null ? 'Не загрузился — нажмите' : 'Загружаем…'}</Text>
            ) : (
              <Text style={[styles.balance, numeric]} numberOfLines={1} adjustsFontSizeToFit accessibilityLabel={hidden ? 'Сумма скрыта' : undefined}>
                {hidden ? '••••••' : p.totals.equity === null ? '—' : formatDecimal(p.totals.equity, 2, 2)}
              </Text>
            )}
            {p !== null && pnl !== null ? (
              <View style={styles.changePill} accessibilityLabel={`С начала: ${formatSignedPercent(p.totals.totalPnlPercent)}`}>
                <Text style={[typography.caption, numeric, styles.changeText]}>{hidden ? '••••' : `${up ? '▲' : '▼'} ${formatSignedPercent(p.totals.totalPnlPercent)}`}</Text>
              </View>
            ) : null}
          </Pressable>
        </View>

        {/* The bent PnL badge: a black capsule laid along the arc of the shortcuts. */}
        {p !== null && pnl !== null ? (
          <View style={styles.pnl} accessible accessibilityLabel={`Результат демо-счёта ${formatSigned(pnl)} ${p.quoteAsset}`}>
            <View style={styles.pnlIcon}>
              <MaterialIcons name="rocket-launch" size={16} color={colors.sheet} />
            </View>
            <Text style={[styles.pnlText, numeric]} numberOfLines={1}>
              {hidden ? 'PnL ••••' : `PnL ${formatSigned(pnl)}`}
            </Text>
          </View>
        ) : null}

        {actions.map((a, i) => (
          <View key={a.key} style={[styles.arcItem, ARC[i] ?? ARC[ARC.length - 1]]}>
            <Circle icon={a.icon} label={a.label} onPress={a.onPress} size={50} />
          </View>
        ))}
      </View>
    </View>
  );
}

/** Positions of the shortcuts along the arc (top right → bottom centre), in px from the body box. */
const ARC = [
  { right: 2, top: 78 },
  { right: 14, top: 138 },
  { right: 46, top: 194 },
  { right: 100, top: 234 },
  { right: 160, top: 252 },
] as const;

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
      <MaterialIcons name={icon} size={21} color={colors.onSheet} />
      {badge > 0 ? (
        <View style={styles.badge}>
          <Text style={styles.badgeText}>{badge > 99 ? '99+' : badge}</Text>
        </View>
      ) : null}
    </Pressable>
  );
}

/** Hatched oval: thin diagonal strokes clipped by an ellipse. Decoration only, hidden from readers. */
function Hatch({ style }: { style: object }) {
  return (
    <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={[styles.hatch, style]}>
      {Array.from({ length: 22 }, (_, i) => (
        <View key={i} style={[styles.hatchLine, { left: i * 7 - 30 }]} />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  hero: { backgroundColor: colors.sheet, paddingHorizontal: spacing.lg, paddingTop: spacing.md, paddingBottom: spacing.xxl + spacing.lg, overflow: 'hidden' },
  pressed: { opacity: 0.75 },
  topRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  topRight: { flexDirection: 'row', gap: spacing.sm },
  avatar: { width: 54, height: 54, borderRadius: 27, backgroundColor: colors.onSheet, alignItems: 'center', justifyContent: 'center', borderWidth: 3, borderColor: 'rgba(10, 13, 10, 0.12)' },
  avatarText: { color: colors.sheet, fontSize: 22, fontWeight: '800' },
  body: { height: 300 },
  balanceCol: { position: 'absolute', left: 0, top: 96, right: 120 },
  balanceBlock: { gap: spacing.xs },
  ink: { color: colors.onSheet },
  inkMuted: { color: colors.onSheetMuted },
  balance: { color: colors.onSheet, fontSize: 46, lineHeight: 52, fontWeight: '600', letterSpacing: -1.4 },
  changePill: { alignSelf: 'flex-start', backgroundColor: colors.onSheet, borderRadius: radius.pill, paddingHorizontal: spacing.md, paddingVertical: 5, marginTop: spacing.xs },
  changeText: { color: colors.sheet, fontWeight: '700' },
  pnl: {
    position: 'absolute',
    right: -4,
    top: 6,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    backgroundColor: colors.onSheet,
    borderRadius: radius.pill,
    paddingLeft: 6,
    paddingRight: spacing.lg,
    paddingVertical: 6,
    transform: [{ rotate: '18deg' }],
    maxWidth: 220,
  },
  pnlIcon: { width: 28, height: 28, borderRadius: 14, alignItems: 'center', justifyContent: 'center', backgroundColor: '#1D221B' },
  pnlText: { color: colors.sheet, fontSize: 16, fontWeight: '700', letterSpacing: -0.2 },
  arcItem: { position: 'absolute' },
  circle: { alignItems: 'center', justifyContent: 'center', borderWidth: 1.5, borderColor: colors.onSheetLine, backgroundColor: 'rgba(255, 255, 255, 0.08)' },
  circlePressed: { backgroundColor: colors.sheetPressed, transform: [{ scale: 0.95 }] },
  badge: { position: 'absolute', top: -3, right: -3, minWidth: 18, height: 18, borderRadius: 9, paddingHorizontal: 4, backgroundColor: colors.onSheet, alignItems: 'center', justifyContent: 'center' },
  badgeText: { color: colors.sheet, fontSize: 10, fontWeight: '800' },
  hatch: { position: 'absolute', width: 120, height: 66, borderRadius: 60, overflow: 'hidden', transform: [{ rotate: '-24deg' }] },
  hatchTop: { left: 70, top: 64 },
  hatchBottom: { left: 20, top: 296 },
  hatchLine: { position: 'absolute', top: -20, width: 1.4, height: 110, backgroundColor: 'rgba(10, 13, 10, 0.55)', transform: [{ rotate: '35deg' }] },
});
