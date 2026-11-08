import { useLocalSearchParams, useRouter } from 'expo-router';
import { useMemo } from 'react';

import { Screen, ScreenHeader } from '../src/components';
import { PriceAlertsScreen } from '../src/priceAlerts';

function one(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** Ценовые оповещения (этап 11). Открываются с главной кнопкой «Оповещения». */
export default function PriceAlertsRoute() {
  const router = useRouter();
  // From a coin page: open the form with that coin already chosen.
  const params = useLocalSearchParams<{ coin?: string; name?: string; symbol?: string; image?: string }>();
  const coinId = one(params.coin);
  const name = one(params.name);
  const symbol = one(params.symbol);
  const image = one(params.image);
  // Stable object: the form resets its choice when this changes.
  const initialCoin = useMemo(
    () =>
      coinId !== undefined && /^[a-z0-9][a-z0-9-]{0,79}$/.test(coinId)
        ? { id: coinId, name: name ?? coinId, symbol: (symbol ?? '').toUpperCase(), image: image !== undefined && image.startsWith('https://') ? image : null, marketCapRank: null }
        : undefined,
    [coinId, name, symbol, image],
  );
  return (
    <Screen>
      <ScreenHeader title="Оповещения" onBack={() => (router.canGoBack() ? router.back() : router.replace('/'))} />
      <PriceAlertsScreen key={initialCoin?.id ?? 'list'} showTitle={false} initialCoin={initialCoin} onCoinPress={(id) => router.push({ pathname: '/coin/[id]', params: { id } })} />
    </Screen>
  );
}
