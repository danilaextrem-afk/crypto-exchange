import { useRouter } from 'expo-router';

import { Screen, ScreenHeader } from '../src/components';
import { SettingsScreen } from '../src/account/AccountScreens';

export default function Route() {
  const router = useRouter();
  return (
    <Screen>
      <ScreenHeader title="Настройки" onBack={() => (router.canGoBack() ? router.back() : router.replace('/'))} />
      <SettingsScreen onOpenAbout={() => router.push('/about')} />
    </Screen>
  );
}
