import { useLocalSearchParams, useRouter } from 'expo-router';

import { Screen } from '../../src/components';
import { TradeScreen } from '../../src/trading/TradeScreen';

/** «Торговля»: DEMO trading on live order books of every configured pair. */
export default function TradeRoute() {
  const router = useRouter();
  const params = useLocalSearchParams<{ symbol?: string }>();
  return (
    <Screen>
      <TradeScreen
        key={params.symbol ?? 'default'}
        initialSymbol={typeof params.symbol === 'string' ? params.symbol : undefined}
        onOpenBook={(symbol) => router.push({ pathname: '/orderbook/[symbol]', params: { symbol } })}
        onOpenHistory={() => router.push('/history')}
        onExplainError={(question) => router.push({ pathname: '/support', params: { ask: question } })}
        onOpenCoin={(id) => router.push({ pathname: '/coin/[id]', params: { id } })}
      />
    </Screen>
  );
}
