import { Stack, useRouter, useSegments } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useEffect } from 'react';
import { ActivityIndicator, Platform, StyleSheet, Text, View } from 'react-native';

import { AuthProvider, useAuth } from '../src/auth/AuthProvider';
import { AppLockProvider } from '../src/security/AppLock';
import { Button } from '../src/components';
import { NotificationsProvider } from '../src/notifications/NotificationsProvider';
import { FavoritesProvider } from '../src/providers/FavoritesProvider';
import { MarketsProvider } from '../src/providers/MarketsProvider';
import { colors, spacing, typography } from '../src/theme';
import { DesktopShell } from '../src/ui/AppShell';
import { DialogHost } from '../src/ui/dialog';
import { useReduceMotion } from '../src/ui/motion';

/** Sends signed-out users to the welcome screen and signed-in users away from it. */
function AuthGate() {
  const { state, retry } = useAuth();
  const segments = useSegments();
  const router = useRouter();
  const inAuth = segments[0] === '(auth)';
  useEffect(() => {
    if (state.status === 'signedOut' && !inAuth) router.replace('/welcome');
    else if (state.status === 'signedIn' && inAuth) router.replace('/');
  }, [state.status, inAuth, router]);

  if (state.status === 'loading') {
    return (
      <View style={styles.overlay} accessibilityLabel="Загрузка VeltriX">
        <Text style={styles.brand}>
          Veltri<Text style={{ color: colors.accent }}>X</Text>
        </Text>
        <ActivityIndicator color={colors.accent} />
      </View>
    );
  }
  if (state.status === 'offline') {
    return (
      <View style={styles.overlay}>
        <Text style={[typography.heading, styles.text]}>Нет связи с VeltriX</Text>
        <Text style={[typography.body, styles.muted]}>Проверьте интернет. Приложение автоматически попробует восстановить сеанс.</Text>
        <Button label="Повторить" onPress={() => void retry()} />
      </View>
    );
  }
  return null;
}

/**
 * Root layout: shared state (session, notifications, favourites, market list) and the screen stack.
 * (auth) = welcome / login / register; (tabs) = bottom navigation; the rest open above the tabs.
 */
export default function RootLayout() {
  const reduceMotion = useReduceMotion();
  const animation = reduceMotion ? 'none' : Platform.OS === 'ios' ? 'default' : 'fade';
  return (
    <AppLockProvider>
    <AuthProvider>
      <NotificationsProvider>
        <FavoritesProvider>
          <MarketsProvider>
            <StatusBar style="light" />
            <DialogHost />
            <DesktopShell>
            <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: colors.background }, animation }}>
              {/* On Android the cold-start redirect replaces a drawing tab hierarchy. */}
              <Stack.Screen name="(auth)" options={Platform.OS === 'android' ? { animation: 'none' } : undefined} />
              <Stack.Screen name="(tabs)" />
              <Stack.Screen name="coin/[id]" />
              <Stack.Screen name="orderbook/[symbol]" />
              <Stack.Screen name="history" />
              <Stack.Screen name="analytics" />
              <Stack.Screen name="journal" />
              <Stack.Screen name="futures" />
              <Stack.Screen name="favorites" />
              <Stack.Screen name="converter" />
              <Stack.Screen name="price-alerts" />
              <Stack.Screen name="compare" />
              <Stack.Screen name="notifications" />
              <Stack.Screen name="settings" />
              <Stack.Screen name="assistant" />
              <Stack.Screen name="support" />
              <Stack.Screen name="education" />
              <Stack.Screen name="about" />
              <Stack.Screen name="admin" />
              <Stack.Screen name="community" />
            </Stack>
            </DesktopShell>
            <AuthGate />
          </MarketsProvider>
        </FavoritesProvider>
      </NotificationsProvider>
    </AuthProvider>
    </AppLockProvider>
  );
}

const styles = StyleSheet.create({
  overlay: { ...StyleSheet.absoluteFillObject, backgroundColor: colors.background, alignItems: 'center', justifyContent: 'center', gap: spacing.lg, padding: spacing.xl },
  brand: { fontSize: 34, fontWeight: '900', color: colors.textPrimary, letterSpacing: -1 },
  text: { color: colors.textPrimary, textAlign: 'center' },
  muted: { color: colors.textSecondary, textAlign: 'center' },
});
