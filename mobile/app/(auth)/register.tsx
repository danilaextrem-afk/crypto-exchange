import { useRouter } from 'expo-router';

import { RegisterScreen } from '../../src/auth/AuthScreens';
import { Screen } from '../../src/components';

export default function RegisterRoute() {
  const router = useRouter();
  return (
    <Screen>
      <RegisterScreen onBack={() => (router.canGoBack() ? router.back() : router.replace('/welcome'))} onLogin={() => router.replace('/login')} />
    </Screen>
  );
}
