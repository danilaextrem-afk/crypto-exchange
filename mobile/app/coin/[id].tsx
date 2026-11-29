import { useLocalSearchParams, useRouter } from 'expo-router';
import { StyleSheet, useWindowDimensions, View } from 'react-native';

import { useAuth } from '../../src/auth/AuthProvider';
import { Button } from '../../src/components';
import CoinDetailScreen from '../../src/screens/CoinDetailScreen';
import { sizes, spacing } from '../../src/theme';
import { QuickActions } from '../../src/dashboard/components/QuickActions';
import type { QuickAction } from '../../src/dashboard/components/QuickActions';
import { pairForCoin } from '../../src/utils/assetLinks';
import { coinQuestion } from '../../src/ai/askAbout';

export default function CoinRoute() {
  const router = useRouter();
  const { config } = useAuth();
  const params = useLocalSearchParams<{ id?: string | string[] }>();
  const coinId = Array.isArray(params.id) ? params.id[0] : params.id;
  const { width } = useWindowDimensions();
  const contentWidth = Math.min(width, 640) - sizes.screenPadding * 2;

  // Opened directly with nowhere to go back to: fall back to the Markets tab.
  const goBack = (): void => {
    if (router.canGoBack()) router.back();
    else router.replace('/markets');
  };

  return (
    <CoinDetailScreen
      coinId={coinId}
      onBack={goBack}
      renderActions={(coin) => {
        // By CoinGecko id, not by ticker (Phase 4: tickers are not unique).
        const pair = pairForCoin(config?.pairs, coin.id);
        const alertParams = { coin: coin.id, name: coin.name, symbol: coin.symbol, ...(coin.imageUrl ? { image: coin.imageUrl } : {}) };
        // One primary action (lime pill, full width) and the tools as labelled tiles below: the
        // label fits on one line and every tool says what it does (HIG → Buttons; Simplicity).
        const tools: QuickAction[] = [
          { key: 'alert', label: 'Оповещение', icon: 'notifications-none', hint: 'Создать ценовое оповещение по этой монете', onPress: () => router.push({ pathname: '/price-alerts', params: alertParams }) },
          { key: 'compare', label: 'Сравнить', icon: 'compare-arrows', hint: 'Сравнить с другими монетами', onPress: () => router.push({ pathname: '/compare', params: { ids: coin.id } }) },
          { key: 'ask', label: 'Спросить AI', icon: 'auto-awesome', hint: 'Подставит вопрос об этой монете в AI Assistant; отправите его вы', onPress: () => router.push({ pathname: '/assistant', params: { ask: coinQuestion(coin) } }) },
        ];
        return (
          <View style={styles.actions}>
            {pair !== undefined ? (
              <Button
                label="Торговать · DEMO"
                accessibilityHint={`Откроет демо-торговлю ${pair.baseAsset}/${pair.quoteAsset} с виртуальными средствами`}
                onPress={() => router.navigate({ pathname: '/trade', params: { symbol: pair.symbol, mode: 'demo' } })}
              />
            ) : null}
            <QuickActions actions={tools} columns={3} containerWidth={contentWidth} />
          </View>
        );
      }}
    />
  );
}

const styles = StyleSheet.create({
  actions: { gap: spacing.sm, marginHorizontal: sizes.screenPadding, marginBottom: spacing.sm },
});
