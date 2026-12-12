import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { Tabs } from 'expo-router';
import { Platform, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useAuth } from '../../src/auth/AuthProvider';
import { useNotificationsBadge } from '../../src/notifications/NotificationsProvider';

import { colors, radius } from '../../src/theme';
import { useLayout } from '../../src/ui/layout';
import { tapHaptic } from '../../src/ui/motion';

type IconName = keyof typeof MaterialIcons.glyphMap;


const icon = (name: IconName) =>
  function TabIcon({ color, size, focused }: { color: string; size: number; focused: boolean }) {
    return (
      <View style={[tabStyles.pill, focused && tabStyles.pillActive]}>
        <MaterialIcons name={name} size={size - 2} color={color} />
      </View>
    );
  };

const tabStyles = StyleSheet.create({
  pill: { width: 52, height: 30, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center' },
  pillActive: { backgroundColor: Platform.OS === 'android' ? colors.accentMuted : colors.surfaceHigh },
  chrome: { ...StyleSheet.absoluteFillObject, backgroundColor: Platform.OS === 'web' ? colors.surfaceGlass : colors.surfaceSunken, ...Platform.select({ web: { backdropFilter: 'blur(14px)' } }) },
});

/** Bottom navigation: lime marks the active tab (accent = action/state, never P&L). */
export default function TabsLayout() {
  const { state } = useAuth();
  const { unreadCount } = useNotificationsBadge();
  const insets = useSafeAreaInsets();
  const { desktop } = useLayout();

  // A cold Android launch resolves the tab route before the root auth redirect.
  // Do not mount that native view tree while the session is being resolved.
  // AuthGate still owns the loading/offline UI and routing.
  if (Platform.OS === 'android' && state.status !== 'signedIn') return null;

  return (
    <Tabs
      // Wide screens (the website on a computer): the sidebar of DesktopShell replaces the bottom tabs.
      tabBar={desktop ? () => null : undefined}
      backBehavior={Platform.OS === 'android' ? 'history' : undefined}
      screenListeners={({ navigation }: { navigation: { isFocused(): boolean } }) => ({
        tabPress: () => { if (Platform.OS === 'android' && !navigation.isFocused()) tapHaptic(); },
      })}
      screenOptions={{
        headerShown: false,
        // Android uses a resized viewport for text input; return this space to the form.
        tabBarHideOnKeyboard: Platform.OS === 'android',
        tabBarPosition: desktop ? 'left' : 'bottom',
        tabBarActiveTintColor: colors.accent,
        tabBarInactiveTintColor: colors.textTertiary,
        // 58 pt for icon + label, plus the home-indicator inset (34 pt on Face ID iPhones, 0 elsewhere).
        tabBarBackground: () => <View style={tabStyles.chrome} />,
        tabBarStyle: { backgroundColor: 'transparent', borderTopColor: colors.border, height: 62 + insets.bottom, paddingTop: 6, paddingBottom: Math.max(insets.bottom, 6) },
        tabBarLabelStyle: { fontSize: 11, fontWeight: '700', letterSpacing: 0.3 },
        tabBarBadgeStyle: { backgroundColor: colors.accent, color: colors.textOnAccent, fontSize: 11, fontWeight: '800' },
      }}
    >
      <Tabs.Screen name="index" options={{ title: 'Главная', tabBarIcon: icon('space-dashboard') }} />
      <Tabs.Screen name="markets" options={{ title: 'Рынки', tabBarButtonTestID: 'bottom-tab-markets', tabBarIcon: icon('show-chart') }} />
      <Tabs.Screen name="trade" options={{ title: 'Торговля', tabBarIcon: icon('candlestick-chart') }} />
      <Tabs.Screen name="assets" options={{ title: 'Активы', tabBarIcon: icon('account-balance-wallet') }} />
      <Tabs.Screen name="portfolio" options={{ href: null }} />
      <Tabs.Screen name="profile" options={{ href: null }} />
      <Tabs.Screen name="services" options={{
        title: 'Сервисы',
        tabBarAccessibilityLabel: unreadCount > 0 ? `Сервисы, непрочитанных уведомлений: ${unreadCount}` : 'Сервисы',
        tabBarButtonTestID: 'bottom-tab-services',
        tabBarIcon: icon('apps'),
        tabBarBadge: unreadCount > 0 ? unreadCount : undefined,
      }} />
    </Tabs>
  );
}
