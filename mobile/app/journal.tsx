import { useRouter } from 'expo-router';

import { Screen, ScreenHeader } from '../src/components';
import { JournalScreen } from '../src/trading/JournalScreen';

export default function Route() {
  const router = useRouter();
  return (
    <Screen>
      <ScreenHeader title="Журнал сделок" subtitle="Заметки, теги и причины входа и выхода" onBack={() => (router.canGoBack() ? router.back() : router.replace('/portfolio'))} />
      <JournalScreen onOpenTrade={() => router.push({ pathname: '/trade', params: { mode: 'demo' } })} />
    </Screen>
  );
}
