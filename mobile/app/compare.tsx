import { useLocalSearchParams, useRouter } from 'expo-router';

import { Screen, ScreenHeader } from '../src/components';
import { CompareScreen } from '../src/compare/CompareScreen';
import { parseCompareIds } from '../src/compare/compareModel';
import { compareQuestion } from '../src/ai/askAbout';

/** Сравнение монет (Phase 4). `/compare?ids=bitcoin,ethereum` — до трёх CoinGecko id. */
export default function CompareRoute() {
  const router = useRouter();
  const params = useLocalSearchParams<{ ids?: string | string[] }>();
  const ids = parseCompareIds(params.ids);
  return (
    <Screen>
      <ScreenHeader title="Сравнение" subtitle="до трёх монет" onBack={() => (router.canGoBack() ? router.back() : router.replace('/markets'))} />
      <CompareScreen
        initialIds={ids}
        onOpenCoin={(id) => router.push({ pathname: '/coin/[id]', params: { id } })}
        onAskAi={(coins) => router.push({ pathname: '/assistant', params: { ask: compareQuestion(coins) } })}
      />
    </Screen>
  );
}
