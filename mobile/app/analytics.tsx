import { useRouter } from 'expo-router';

import { Screen, ScreenHeader } from '../src/components';
import { AnalyticsScreen } from '../src/trading/AnalyticsScreen';

export default function Route() {
  const router = useRouter();
  return (
    <Screen>
      <ScreenHeader title="Аналитика" subtitle="Результаты DEMO-торговли по данным сервера" onBack={() => (router.canGoBack() ? router.back() : router.replace('/portfolio'))} />
      <AnalyticsScreen onAsk={(question) => router.push({ pathname: '/assistant', params: { ask: question } })} onOpenJournal={() => router.push('/journal')} onOpenTrade={() => router.push({ pathname: '/trade', params: { mode: 'demo' } })} />
    </Screen>
  );
}
