import { useRouter } from 'expo-router';

import { Screen, ScreenHeader } from '../src/components';
import { WalletAvailability } from '../src/exchange/ExchangeAvailability';

export default function AssetsRoute() {
  const router = useRouter();
  return (
    <Screen>
      <ScreenHeader title="Активы" onBack={() => router.canGoBack() ? router.back() : router.replace('/')} />
      <WalletAvailability onDemo={() => router.navigate('/portfolio')} />
    </Screen>
  );
}
