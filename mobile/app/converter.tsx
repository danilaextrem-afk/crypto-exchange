import { useRouter } from 'expo-router';

import { Screen, ScreenHeader } from '../src/components';
import { ConverterScreen } from '../src/features/converter';

/** Конвертер (этап 10). Открывается с главной кнопкой «Конвертер». */
export default function ConverterRoute() {
  const router = useRouter();
  return (
    <Screen>
      <ScreenHeader title="Конвертер" onBack={() => (router.canGoBack() ? router.back() : router.replace('/'))} />
      <ConverterScreen showTitle={false} colorScheme="dark" />
    </Screen>
  );
}
