import { useRouter } from 'expo-router';

import { Screen, ScreenHeader } from '../../src/components';
import { WalletAvailability } from '../../src/exchange/ExchangeAvailability';

export default function AssetsRoute() {
  const router = useRouter();
  return (
    <Screen>
      <ScreenHeader title="Активы" />
      <WalletAvailability
        onSandboxSpot={() => router.navigate({ pathname: '/trade', params: { mode: 'spot' } })}
        onDemo={() => router.navigate('/portfolio')}
      />
    </Screen>
  );
}
