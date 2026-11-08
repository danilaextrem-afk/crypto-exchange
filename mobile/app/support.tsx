import { useLocalSearchParams, useRouter } from 'expo-router';

import { SupportScreen } from '../src/ai/AiScreens';
import { Screen } from '../src/components';

/** Params: `ask` — question to put into AI Support (e.g. «what does this error mean?»), `article` — help article to open. */
export default function Route() {
  const router = useRouter();
  const params = useLocalSearchParams<{ ask?: string; article?: string }>();
  const text = (value: unknown) => (typeof value === 'string' && value.trim() !== '' ? value.slice(0, 500) : undefined);
  return (
    <Screen>
      <SupportScreen onBack={() => (router.canGoBack() ? router.back() : router.replace('/'))} initialAsk={text(params.ask)} initialArticle={text(params.article)} />
    </Screen>
  );
}
