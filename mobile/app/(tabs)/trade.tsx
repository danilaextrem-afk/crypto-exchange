import { useLocalSearchParams, useRouter } from 'expo-router';
import { StyleSheet, View } from 'react-native';

import { Screen } from '../../src/components';
import { TradingAvailability } from '../../src/exchange/ExchangeAvailability';
import { useFuturesEntry } from '../../src/futures/useFuturesEntry';
import { spacing } from '../../src/theme';
import { TradeScreen } from '../../src/trading/TradeScreen';
import { Segmented } from '../../src/ui/kit';

const MODES = [
  { value: 'spot', label: 'Спот' },
  { value: 'futures', label: 'Фьючерсы' },
  { value: 'demo', label: 'Спот DEMO' },
] as const;

export default function TradeRoute() {
  const router = useRouter();
  const params = useLocalSearchParams<{ symbol?: string; mode?: string }>();
  const futuresDemo = useFuturesEntry();
  const mode = params.mode === 'demo' ? 'demo' : params.mode === 'futures' ? 'futures' : 'spot';
  const symbol = typeof params.symbol === 'string' ? params.symbol : undefined;
  const select = (next: string) => router.replace({
    pathname: '/trade',
    params: { mode: next, ...(symbol ? { symbol } : {}) },
  });
  return (
    <Screen>
      <View style={styles.modes}>
        <Segmented options={MODES} value={mode} onChange={select} accessibilityLabel="Режим торговли" />
      </View>
      {mode === 'demo' ? (
        <TradeScreen
          key={symbol ?? 'default'}
          initialSymbol={symbol}
          onOpenBook={(pair) => router.push({ pathname: '/orderbook/[symbol]', params: { symbol: pair } })}
          onOpenHistory={() => router.push('/history')}
          onExplainError={(question) => router.push({ pathname: '/support', params: { ask: question } })}
          onOpenCoin={(id) => router.push({ pathname: '/coin/[id]', params: { id } })}
        />
      ) : (
        <TradingAvailability key={symbol ?? "default"} onOpenCoin={(id) => router.push({ pathname: '/coin/[id]', params: { id } })} market={mode} initialSymbol={symbol} onMarket={() => router.navigate('/markets')} onDemo={() => select('demo')} onFuturesDemo={futuresDemo ? () => router.push('/futures') : undefined} />
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  modes: { width: '100%', maxWidth: 460, alignSelf: 'center', paddingHorizontal: spacing.lg, paddingVertical: spacing.sm },
});
