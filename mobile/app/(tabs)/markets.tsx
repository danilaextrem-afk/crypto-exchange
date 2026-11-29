import { useRouter } from 'expo-router';

import MarketsExplorerScreen from '../../src/screens/MarketsExplorerScreen';

/** «Рынок»: stage 8 explorer (categories, filters, sorting, search) on the backend market-data gateway. */
export default function MarketsRoute() {
  const router = useRouter();
  return (
    <MarketsExplorerScreen
      onCoinPress={(coin) => router.push({ pathname: '/coin/[id]', params: { id: coin.id } })}
      onOpenTrade={(symbol) => router.push({ pathname: '/trade', params: { symbol, mode: 'demo' } })}
    />
  );
}
