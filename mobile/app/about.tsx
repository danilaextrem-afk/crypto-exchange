import { useRouter } from 'expo-router';

import { Screen, ScreenHeader } from '../src/components';
import { AboutScreen } from '../src/web/AboutScreen';

export default function Route() {
  const router = useRouter();
  return (
    <Screen>
      <ScreenHeader title="О платформе" onBack={() => (router.canGoBack() ? router.back() : router.replace('/'))} />
      <AboutScreen />
    </Screen>
  );
}
