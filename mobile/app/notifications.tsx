import { useRouter } from 'expo-router';

import { Screen, ScreenHeader } from '../src/components';
import { NotificationsScreen } from '../src/notifications/NotificationsScreen';

export default function Route() {
  const router = useRouter();
  return (
    <Screen>
      <ScreenHeader title="Уведомления" onBack={() => (router.canGoBack() ? router.back() : router.replace('/'))} />
      <NotificationsScreen target={{ openOrder: () => router.push('/history'), openCoin: (id) => router.push({ pathname: '/coin/[id]', params: { id } }), openSettings: () => router.push('/settings') }} />
    </Screen>
  );
}
