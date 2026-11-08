import { useRouter } from 'expo-router';

import { useAuth } from '../../src/auth/AuthProvider';
import { WelcomeScreen } from '../../src/auth/AuthScreens';
import { Screen } from '../../src/components';

export default function WelcomeRoute() {
  const router = useRouter();
  const { state } = useAuth();
  return (
    <Screen>
      <WelcomeScreen
        onRegister={() => router.push('/register')}
        onLogin={() => router.push('/login')}
        notice={state.status === 'signedOut' && state.reason === 'expired' ? 'Сеанс завершён. Войдите снова.' : null}
      />
    </Screen>
  );
}
