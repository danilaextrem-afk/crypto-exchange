import { useRouter } from 'expo-router';
import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { Screen } from '../../src/components';
import { PortfolioScreen } from '../../src/portfolio';
import { colors, spacing, typography } from '../../src/theme';
import { DemoPortfolio } from '../../src/trading/DemoPortfolio';
import { Segmented } from '../../src/ui/kit';

type Section = 'demo' | 'own';

/**
 * «Портфель» — one portfolio, two clearly separated sections:
 *  - «Демо-счёт»: positions and P&L of DEMO trading (server);
 *  - «Мои активы»: the stage 9 manual tracker of coins kept elsewhere (on the device).
 */
export default function PortfolioRoute() {
  const router = useRouter();
  const [section, setSection] = useState<Section>('demo');
  return (
    <Screen>
      <View style={styles.header}>
        <Text accessibilityRole="header" style={[typography.title, styles.title]}>
          Портфель
        </Text>
        <Segmented options={[{ value: 'demo', label: 'Демо-счёт' }, { value: 'own', label: 'Личный учёт' }]} value={section} onChange={(v) => setSection(v as Section)} accessibilityLabel="Раздел портфеля" />
      </View>
      {section === 'demo' ? (
        <DemoPortfolio onTrade={(symbol) => router.navigate(symbol ? { pathname: '/trade', params: { symbol, mode: 'demo' } } : { pathname: '/trade', params: { mode: 'demo' } })} onOpenHistory={() => router.push('/history')} onOpenAnalytics={() => router.push('/analytics')} onOpenJournal={() => router.push('/journal')} />
      ) : (
        <PortfolioScreen showTitle={false} onCoinPress={(id) => router.push({ pathname: '/coin/[id]', params: { id } })} />
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  header: { paddingHorizontal: spacing.lg, paddingTop: spacing.sm, gap: spacing.md },
  title: { color: colors.textPrimary },
});
