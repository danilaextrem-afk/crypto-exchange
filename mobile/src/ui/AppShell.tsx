import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { usePathname, useRouter, useSegments } from 'expo-router';
import type { ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { useFuturesEntry } from '../futures/useFuturesEntry';
import { useAuth } from '../auth/AuthProvider';
import { useNotificationsBadge } from '../notifications/NotificationsProvider';
import { colors, elevation, numeric, radius, spacing, typography } from '../theme';
import { formatDecimal } from '../trading/format';
import { feedLabel, useLiveQuote } from '../trading/hooks';
import { BrandMark } from './Brand';
import { LiveDot } from './kit';
import { useLayout } from './layout';

type IconName = keyof typeof MaterialIcons.glyphMap;

interface NavItem {
  readonly href: string;
  readonly label: string;
  readonly icon: IconName;
  /** Other paths that belong to this section (the coin page belongs to «Рынок»). */
  readonly match?: readonly string[];
  /** Futures simulator: hidden while its flag is off and there are no open positions. */
  readonly futures?: boolean;
}

/** One map of the product for the website: every section is one click away from any page. */
const GROUPS: readonly { title: string; items: readonly NavItem[] }[] = [
  {
    title: 'Рынок',
    items: [
      { href: '/', label: 'Главная', icon: 'space-dashboard' },
      { href: '/markets', label: 'Рынок', icon: 'show-chart', match: ['/coin', '/compare', '/favorites'] },
      { href: '/trade', label: 'Терминал', icon: 'candlestick-chart', match: ['/orderbook'] },
      { href: '/portfolio', label: 'Портфель', icon: 'donut-large' },
      { href: '/analytics', label: 'Аналитика', icon: 'insights' },
      { href: '/journal', label: 'Журнал', icon: 'edit-note' },
      { href: '/futures', label: 'Фьючерсы (ДЕМО)', icon: 'swap-vert', futures: true },
      { href: '/history', label: 'История', icon: 'receipt-long' },
    ],
  },
  {
    title: 'Помощь',
    items: [
      { href: '/assistant', label: 'AI Assistant', icon: 'auto-awesome' },
      { href: '/support', label: 'Поддержка', icon: 'support-agent' },
      { href: '/community', label: 'Сообщество', icon: 'forum' },
    ],
  },
  {
    title: 'Аккаунт',
    items: [
      { href: '/profile', label: 'Профиль', icon: 'person-outline', match: ['/notifications', '/price-alerts', '/converter'] },
      { href: '/settings', label: 'Настройки', icon: 'tune' },
      { href: '/about', label: 'О платформе', icon: 'info-outline' },
    ],
  },
];

function isActive(item: NavItem, path: string): boolean {
  if (item.href === '/') return path === '/' || path === '';
  return path === item.href || path.startsWith(`${item.href}/`) || (item.match ?? []).some((m) => path === m || path.startsWith(`${m}/`));
}

/**
 * Desktop sidebar (≥ 1024 px): the whole product in three groups. Below 1200 px it folds to an icon
 * rail so the terminal keeps its width; labels stay available to screen readers and as tooltips.
 */
export function AppSidebar() {
  const router = useRouter();
  const path = usePathname();
  const { width } = useLayout();
  const { unreadCount } = useNotificationsBadge();
  const futuresEntry = useFuturesEntry();
  const { config } = useAuth();
  // The terminal takes every pixel it can: there the sidebar is always the icon rail.
  const rail = width < 1200 || path === '/trade' || path.startsWith('/trade/');
  return (
    <View style={[styles.bar, rail && styles.rail]} role="navigation">
      <Pressable accessibilityRole="link" accessibilityLabel="VeltriX — главная" onPress={() => router.navigate('/')} style={[styles.brand, rail && styles.brandRail]}>
        <BrandMark size={rail ? 34 : 30} wordmark={!rail} />
      </Pressable>
      {GROUPS.map((group) => (
        <View key={group.title} style={styles.group}>
          {rail ? <View style={styles.groupRule} /> : <Text style={[typography.micro, styles.groupTitle]}>{group.title}</Text>}
          {group.items.filter((item) => (item.futures !== true || futuresEntry) && (item.href !== '/community' || config?.features.community !== false) && (item.href !== '/assistant' || config?.features.aiAssistant === true)).map((item) => {
            const active = isActive(item, path);
            const badge = item.href === '/profile' && unreadCount > 0 ? unreadCount : undefined;
            return (
              <Pressable
                key={item.href}
                accessibilityRole="link"
                accessibilityState={{ selected: active }}
                accessibilityLabel={badge !== undefined ? `${item.label}, непрочитанных: ${badge}` : item.label}
                // Web-only tooltip of react-native-web (ignored on Android).
                {...(rail ? ({ title: item.label } as object) : {})}
                onPress={() => router.navigate(item.href as never)}
                style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [styles.item, rail && styles.itemRail, active && styles.itemActive, (pressed || hovered) && !active && styles.itemHover]}
              >
                {active ? <View style={styles.activeTick} /> : null}
                <MaterialIcons name={item.icon} size={20} color={active ? colors.accent : colors.textSecondary} />
                {rail ? null : <Text style={[typography.bodyStrong, styles.itemText, { color: active ? colors.textPrimary : colors.textSecondary }]}>{item.label}</Text>}
                {badge !== undefined ? (
                  <View style={[styles.badge, rail && styles.badgeRail]}>
                    <Text style={styles.badgeText}>{badge > 99 ? '99+' : badge}</Text>
                  </View>
                ) : null}
              </Pressable>
            );
          })}
        </View>
      ))}
      <View style={styles.flex} />
      {rail ? (
        <View style={styles.demoRail} accessibilityLabel="DEMO: виртуальный баланс, реальных денег нет">
          <Text style={[typography.micro, styles.demoTitle]}>DEMO</Text>
        </View>
      ) : (
        <View style={styles.demo}>
          <Text style={[typography.micro, styles.demoTitle]}>DEMO-режим</Text>
          <Text style={[typography.caption, styles.muted]}>Виртуальный баланс. Реальных денег, депозитов и выводов нет.</Text>
        </View>
      )}
    </View>
  );
}

function TickerItem({ symbol, label }: { symbol: string; label: string }) {
  const state = useLiveQuote(symbol);
  const q = state.quote;
  const mid = q === null ? null : ((Number(q.ask) + Number(q.bid)) / 2).toFixed(2);
  return (
    <View style={styles.ticker} accessible accessibilityLabel={`${label}: ${mid ?? 'нет данных'}`}>
      <Text style={[typography.micro, styles.muted]}>{label}</Text>
      <Text style={[typography.caption, numeric, styles.tickerValue, state.status !== 'live' && styles.muted]}>{mid === null ? '—' : formatDecimal(mid, 2, 2)}</Text>
    </View>
  );
}

/**
 * Bottom status line of the desktop terminal: is the market stream alive, and where each pair is now
 * (VeltriX mid price, live from the server stream). The reader never has to guess whether numbers move.
 */
export function StatusStrip() {
  const { config } = useAuth();
  const pairs = config?.pairs ?? [];
  const first = useLiveQuote(pairs[0]?.symbol ?? null);
  const { width } = useLayout();
  const feed = feedLabel(first);
  return (
    <View style={styles.strip} accessibilityRole="summary">
      <View style={styles.stripLeft}>
        <LiveDot state={feed.dot} />
        <Text style={[typography.caption, { color: feed.dot === 'live' ? colors.textSecondary : colors.warning }]}>{feed.dot === 'live' ? 'Поток котировок: подключён' : `Поток котировок: ${feed.label.toLowerCase()}`}</Text>
      </View>
      <View style={styles.stripTickers}>
        {pairs.map((p) => (
          <TickerItem key={p.symbol} symbol={p.symbol} label={`${p.baseAsset}/${p.quoteAsset}`} />
        ))}
      </View>
      {width >= 1360 ? (
        <Text style={[typography.caption, styles.muted, styles.stripNote]} numberOfLines={1}>
          {config?.dataMode === 'simulated' ? 'Имитация рынка' : 'Bybit'} · цены VeltriX со спредом · только DEMO
        </Text>
      ) : null}
    </View>
  );
}

/**
 * The website frame on a computer: sidebar + page + status line, around EVERY signed-in page (tabs
 * and the pages above them), so navigation never disappears. Phones and tablets keep their own
 * navigation (bottom tabs, back buttons): this frame renders its children untouched there.
 */
export function DesktopShell({ children }: { children: ReactNode }) {
  const { desktop } = useLayout();
  const { state } = useAuth();
  const segments = useSegments();
  const framed = desktop && state.status === 'signedIn' && segments[0] !== '(auth)';
  if (!framed) return <>{children}</>;
  return (
    <View style={styles.shell}>
      <AppSidebar />
      <View style={styles.main}>
        <View style={styles.flex}>{children}</View>
        <StatusStrip />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  shell: { flex: 1, flexDirection: 'row', backgroundColor: colors.backgroundDeep },
  main: { flex: 1, minWidth: 0 },
  flex: { flex: 1 },
  bar: { width: 236, paddingVertical: spacing.lg, paddingHorizontal: spacing.md, gap: spacing.xs, backgroundColor: colors.backgroundDeep, borderRightWidth: StyleSheet.hairlineWidth, borderRightColor: colors.hairlineStrong },
  rail: { width: 76, paddingHorizontal: spacing.sm, alignItems: 'center' },
  brand: { paddingHorizontal: spacing.sm, paddingBottom: spacing.md },
  brandRail: { paddingHorizontal: 0 },
  group: { gap: 2, marginTop: spacing.sm, alignSelf: 'stretch' },
  groupTitle: { color: colors.textTertiary, paddingHorizontal: spacing.md, marginBottom: spacing.xs, marginTop: spacing.xs },
  groupRule: { height: StyleSheet.hairlineWidth, backgroundColor: colors.hairlineStrong, marginVertical: spacing.sm, marginHorizontal: spacing.sm },
  item: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, minHeight: 42, paddingHorizontal: spacing.md, borderRadius: radius.md, borderWidth: 1, borderColor: 'transparent' },
  itemRail: { justifyContent: 'center', paddingHorizontal: 0, minHeight: 46 },
  itemActive: { backgroundColor: colors.accentSoft, borderColor: 'rgba(198, 255, 0, 0.18)' },
  itemHover: { backgroundColor: colors.surface },
  itemText: { flexShrink: 1 },
  activeTick: { position: 'absolute', left: -spacing.md + 2, top: 11, bottom: 11, width: 3, borderRadius: 2, backgroundColor: colors.accent, boxShadow: elevation.glowSoft },
  badge: { marginLeft: 'auto', minWidth: 20, height: 20, borderRadius: 10, paddingHorizontal: 6, backgroundColor: colors.accent, alignItems: 'center', justifyContent: 'center' },
  badgeRail: { position: 'absolute', top: 4, right: 8, marginLeft: 0, minWidth: 16, height: 16, paddingHorizontal: 3 },
  badgeText: { fontSize: 11, fontWeight: '800', color: colors.textOnAccent },
  demo: { gap: 4, padding: spacing.md, borderRadius: radius.md, borderWidth: 1, borderColor: colors.hairlineStrong, backgroundColor: colors.surfaceSunken, alignSelf: 'stretch' },
  demoRail: { paddingVertical: spacing.xs, paddingHorizontal: spacing.xs, borderRadius: radius.sm, borderWidth: 1, borderColor: 'rgba(255, 181, 71, 0.4)' },
  demoTitle: { color: colors.warning },
  muted: { color: colors.textTertiary },
  strip: { flexDirection: 'row', alignItems: 'center', gap: spacing.xl, minHeight: 34, paddingHorizontal: spacing.lg, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.hairlineStrong, backgroundColor: colors.backgroundDeep },
  stripLeft: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  stripTickers: { flex: 1, flexDirection: 'row', gap: spacing.xl, overflow: 'hidden' },
  ticker: { flexDirection: 'row', alignItems: 'baseline', gap: spacing.sm },
  tickerValue: { color: colors.textPrimary, fontWeight: '600' },
  stripNote: { flexShrink: 1 },
});
