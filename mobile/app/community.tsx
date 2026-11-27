import { useRouter } from 'expo-router';

import { Screen, ScreenHeader } from '../src/components';
import { CommunityScreen } from '../src/community/CommunityScreen';

export default function Route() {
  const router = useRouter();
  return (
    <Screen>
      <ScreenHeader title="Сообщество" subtitle="Обсуждение рынка, правила и жалобы" onBack={() => (router.canGoBack() ? router.back() : router.replace('/profile'))} />
      <CommunityScreen />
    </Screen>
  );
}
