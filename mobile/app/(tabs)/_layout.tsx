import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { Tabs } from 'expo-router';
import { StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useNotificationsBadge } from '../../src/notifications/NotificationsProvider';

import { colors, elevation } from '../../src/theme';
import { useLayout } from '../../src/ui/layout';

type IconName = keyof typeof MaterialIcons.glyphMap;

/** The active tab sits on a soft lime pill — the same light as the sidebar on the website. */
const icon = (name: IconName) =>
  function TabIcon({ color, size, focused }: { color: string; size: number; focused: boolean }) {
    return (
      <View style={[tabStyles.pill, focused && tabStyles.pillActive]}>
        <MaterialIcons name={name} size={size - 2} color={color} />
      </View>
    );
  };

const tabStyles = StyleSheet.create({
  pill: { width: 52, height: 30, borderRadius: 15, alignItems: 'center', justifyContent: 'center' },
  pillActive: { backgroundColor: colors.accentSoft, borderWidth: 1, borderColor: 'rgba(198, 255, 0, 0.22)', boxShadow: elevation.glowSoft },
});

/** Bottom navigation: lime marks the active tab (accent = action/state, never P&L). */
export default function TabsLayout() {
  const { unreadCount } = useNotificationsBadge();
  const insets = useSafeAreaInsets();
  const { desktop } = useLayout();
  return (
    <Tabs
      // Wide screens (the website on a computer): the sidebar of DesktopShell replaces the bottom tabs.
      tabBar={desktop ? () => null : undefined}
      screenOptions={{
        headerShown: false,
        tabBarPosition: desktop ? 'left' : 'bottom',
        tabBarActiveTintColor: colors.accent,
        tabBarInactiveTintColor: colors.textTertiary,
        // 58 pt for icon + label, plus the home-indicator inset (34 pt on Face ID iPhones, 0 elsewhere).
        tabBarStyle: { backgroundColor: colors.backgroundDeep, borderTopColor: colors.border, height: 62 + insets.bottom, paddingTop: 6, paddingBottom: Math.max(insets.bottom, 6) },
        tabBarLabelStyle: { fontSize: 11, fontWeight: '700', letterSpacing: 0.3 },
        tabBarBadgeStyle: { backgroundColor: colors.accent, color: colors.textOnAccent, fontSize: 11, fontWeight: '800' },
      }}
    >
      <Tabs.Screen name="index" options={{ title: 'Главная', tabBarIcon: icon('dashboard') }} />
      <Tabs.Screen name="markets" options={{ title: 'Рынки', tabBarIcon: icon('show-chart') }} />
      <Tabs.Screen name="trade" options={{ title: 'Торговля', tabBarIcon: icon('swap-vert') }} />
      <Tabs.Screen name="assets" options={{ title: 'Активы', tabBarIcon: icon('account-balance-wallet') }} />
      <Tabs.Screen name="portfolio" options={{ href: null }} />
      <Tabs.Screen name="profile" options={{ href: null }} />
      <Tabs.Screen name="services" options={{ title: 'Сервисы', tabBarIcon: icon('apps'), tabBarBadge: unreadCount > 0 ? unreadCount : undefined }} />
    </Tabs>
  );
}
