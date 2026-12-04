import { useRouter } from 'expo-router';

import { Screen } from '../src/components';
import { EducationScreen } from '../src/education/EducationScreen';

export default function Route() {
  const router = useRouter();
  return (
    <Screen>
      <EducationScreen onBack={() => (router.canGoBack() ? router.back() : router.replace('/'))} />
    </Screen>
  );
}
