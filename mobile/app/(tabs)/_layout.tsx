import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { Tabs } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useNotificationsBadge } from '../../src/notifications/NotificationsProvider';
import { colors } from '../../src/theme';
import { useLayout } from '../../src/ui/layout';
import { SideNav } from '../../src/ui/SideNav';
import type { SideNavProps } from '../../src/ui/SideNav';

type IconName = keyof typeof MaterialIcons.glyphMap;

const icon = (name: IconName) =>
  function TabIcon({ color, size }: { color: string; size: number }) {
    return <MaterialIcons name={name} size={size} color={color} />;
  };

/** Bottom navigation: lime marks the active tab (accent = action/state, never P&L). */
export default function TabsLayout() {
  const { unreadCount } = useNotificationsBadge();
  const insets = useSafeAreaInsets();
  const { desktop } = useLayout();
  return (
    <Tabs
      // Wide screens (the website on a computer): a sidebar instead of bottom tabs.
      tabBar={desktop ? (props: SideNavProps) => <SideNav {...props} /> : undefined}
      screenOptions={{
        headerShown: false,
        tabBarPosition: desktop ? 'left' : 'bottom',
        tabBarActiveTintColor: colors.accent,
        tabBarInactiveTintColor: colors.textTertiary,
        // 58 pt for icon + label, plus the home-indicator inset (34 pt on Face ID iPhones, 0 elsewhere).
        tabBarStyle: { backgroundColor: colors.backgroundDeep, borderTopColor: colors.border, height: 58 + insets.bottom, paddingTop: 6, paddingBottom: Math.max(insets.bottom, 6) },
        tabBarLabelStyle: { fontSize: 11, fontWeight: '700', letterSpacing: 0.3 },
        tabBarBadgeStyle: { backgroundColor: colors.accent, color: colors.textOnAccent, fontSize: 11, fontWeight: '800' },
      }}
    >
      <Tabs.Screen name="index" options={{ title: 'Главная', tabBarIcon: icon('dashboard') }} />
      <Tabs.Screen name="markets" options={{ title: 'Рынок', tabBarIcon: icon('show-chart') }} />
      <Tabs.Screen name="trade" options={{ title: 'Торговля', tabBarIcon: icon('swap-vert') }} />
      <Tabs.Screen name="portfolio" options={{ title: 'Портфель', tabBarIcon: icon('pie-chart') }} />
      <Tabs.Screen name="profile" options={{ title: 'Профиль', tabBarIcon: icon('person-outline'), tabBarBadge: unreadCount > 0 ? unreadCount : undefined }} />
    </Tabs>
  );
}
