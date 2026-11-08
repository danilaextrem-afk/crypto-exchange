import { useRouter } from 'expo-router';

import { LoginScreen } from '../../src/auth/AuthScreens';
import { Screen } from '../../src/components';

export default function LoginRoute() {
  const router = useRouter();
  return (
    <Screen>
      <LoginScreen onBack={() => (router.canGoBack() ? router.back() : router.replace('/welcome'))} onRegister={() => router.replace('/register')} />
    </Screen>
  );
}
