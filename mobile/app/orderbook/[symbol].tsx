import { useLocalSearchParams, useRouter } from 'expo-router';

import { Screen, ScreenHeader , DemoBadge } from '../../src/components';
import { OrderBookScreen } from '../../src/trading/OrderBookScreen';

export default function OrderBookRoute() {
  const router = useRouter();
  const params = useLocalSearchParams<{ symbol?: string | string[] }>();
  const symbol = (Array.isArray(params.symbol) ? params.symbol[0] : params.symbol) ?? 'BTCUSDT';
  return (
    <Screen>
      <ScreenHeader title={`Стакан ${symbol.replace(/USDT$/, '/USDT')}`} right={<DemoBadge />} onBack={() => (router.canGoBack() ? router.back() : router.replace('/trade'))} />
      <OrderBookScreen symbol={symbol} />
    </Screen>
  );
}
