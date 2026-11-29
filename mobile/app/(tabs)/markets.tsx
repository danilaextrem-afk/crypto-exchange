import { useRouter } from 'expo-router';
import { useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { Screen } from '../../src/components';
import { OwnMarketOverview } from '../../src/exchange/ExchangeAvailability';
import MarketsExplorerScreen from '../../src/screens/MarketsExplorerScreen';
import { spacing } from '../../src/theme';
import { Segmented } from '../../src/ui/kit';

const SOURCES = [
  { value: 'reference', label: 'Справочные цены' },
  { value: 'exchange', label: 'Рынки VeltriX' },
] as const;

export default function MarketsRoute() {
  const router = useRouter();
  const [source, setSource] = useState<typeof SOURCES[number]['value']>('reference');

  return (
    <Screen>
      <View style={styles.sources}>
        <Segmented options={SOURCES} value={source} onChange={setSource} accessibilityLabel="Источники рынка" />
      </View>
      {source === 'exchange' ? (
        <OwnMarketOverview onSelect={(mode) => router.push({ pathname: '/trade', params: { mode } })} />
      ) : (
        <MarketsExplorerScreen
          embedded
          onCoinPress={(coin) => router.push({ pathname: '/coin/[id]', params: { id: coin.id } })}
          onOpenTrade={(symbol) => router.push({ pathname: '/trade', params: { symbol, mode: 'demo' } })}
        />
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  sources: { width: '100%', maxWidth: 460, alignSelf: 'center', paddingHorizontal: spacing.lg, paddingTop: spacing.xs },
});
