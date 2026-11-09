import { ReactNode, useSyncExternalStore } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { getMarketDataFreshness, subscribeMarketDataFreshness } from '../api/marketData';
import { useAuth } from '../auth/AuthProvider';
import { colors, spacing, typography } from '../theme';
import { formatDateTime } from '../trading/format';

/**
 * Base of every screen: dark background, status-bar inset, and — when the server runs on local
 * imitations of the exchanges (MARKET_DATA_MODE=simulated) — a permanent strip saying so, so
 * synthetic numbers can never be mistaken for market data. A second strip appears while CoinGecko
 * does not answer and the server shows its last saved copy (src/api/marketData.ts).
 */
export function Screen({ children, tint }: { children: ReactNode; /** Colour behind the status bar when the screen starts with a lime sheet. */ tint?: string }) {
  const { config } = useAuth();
  const freshness = useSyncExternalStore(subscribeMarketDataFreshness, getMarketDataFreshness);
  return (
    <SafeAreaView edges={['top']} style={[styles.root, tint !== undefined && { backgroundColor: tint }]}>
      {config?.dataMode === 'simulated' ? (
        <View style={styles.simulated} accessibilityRole="alert">
          <Text style={[typography.label, styles.simulatedText]}>Симуляция · данные рынка не настоящие</Text>
        </View>
      ) : null}
      {freshness.stale ? (
        <View style={styles.simulated} accessibilityRole="alert">
          <Text style={[typography.caption, styles.simulatedText]}>
            CoinGecko не отвечает · цены рынка {freshness.dataTime !== null ? `на ${formatDateTime(freshness.dataTime)}` : 'из сохранённой копии'}
          </Text>
        </View>
      ) : null}
      {children}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.background },
  simulated: { backgroundColor: colors.warningMuted, paddingVertical: spacing.xs, alignItems: 'center' },
  simulatedText: { color: colors.warning },
});
