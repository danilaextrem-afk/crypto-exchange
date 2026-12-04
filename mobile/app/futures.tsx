import { useRouter } from 'expo-router';

import { Screen, ScreenHeader } from '../src/components';
import { FuturesScreen } from '../src/futures/FuturesScreen';

/** Симулятор фьючерсов: только виртуальные средства DEMO-счёта. */
export default function FuturesRoute() {
  const router = useRouter();
  return (
    <Screen>
      <ScreenHeader title="Фьючерсы · ДЕМО" subtitle="Виртуальные средства, не деньги" onBack={() => (router.canGoBack() ? router.back() : router.replace('/profile'))} />
      <FuturesScreen />
    </Screen>
  );
}
