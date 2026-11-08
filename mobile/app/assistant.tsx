import { useLocalSearchParams, useRouter } from 'expo-router';

import { AssistantScreen } from '../src/ai/AiScreens';
import { Screen } from '../src/components';

export default function Route() {
  const router = useRouter();
  // From a coin or the comparison: the question (with its facts) is put into the input, not sent.
  const params = useLocalSearchParams<{ ask?: string | string[] }>();
  const raw = Array.isArray(params.ask) ? params.ask[0] : params.ask;
  const draft = raw !== undefined && raw.trim() !== '' ? raw.slice(0, 1_500) : undefined;
  return (
    <Screen>
      <AssistantScreen
        draft={draft}
        onBack={() => (router.canGoBack() ? router.back() : router.replace('/'))}
        onOpenSupport={() => router.replace('/support')}
        onOpenArticle={(id) => router.push({ pathname: '/support', params: { article: id } })}
      />
    </Screen>
  );
}
