import { useRouter } from 'expo-router';

import FavoritesScreen from '../src/screens/FavoritesScreen';

export default function FavoritesRoute() {
  const router = useRouter();
  return (
    <FavoritesScreen
      onBack={() => (router.canGoBack() ? router.back() : router.replace('/'))}
      onCoinPress={(coin) => router.push({ pathname: '/coin/[id]', params: { id: coin.id } })}
      onOpenMarkets={() => router.navigate('/markets')}
    />
  );
}
