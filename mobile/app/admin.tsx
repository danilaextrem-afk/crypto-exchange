import { useRouter } from 'expo-router';

import { AdminScreen } from '../src/admin/AdminScreen';
import { Screen, ScreenHeader } from '../src/components';

export default function Route() {
  const router = useRouter();
  return (
    <Screen>
      <ScreenHeader title="Панель администратора" subtitle="Только для сотрудников VeltriX" onBack={() => (router.canGoBack() ? router.back() : router.replace('/profile'))} />
      <AdminScreen />
    </Screen>
  );
}
