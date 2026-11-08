import { useRouter } from 'expo-router';

import { Screen, ScreenHeader } from '../src/components';
import { HistoryScreen } from '../src/trading/HistoryScreen';

export default function Route() {
  const router = useRouter();
  return (
    <Screen>
      <ScreenHeader title="История операций" onBack={() => (router.canGoBack() ? router.back() : router.replace('/'))} />
      <HistoryScreen />
    </Screen>
  );
}
