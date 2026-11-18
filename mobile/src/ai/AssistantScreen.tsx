import { useState } from 'react';
import { KeyboardAvoidingView, ScrollView, StyleSheet, View } from 'react-native';

import { describeError } from '../api/client';
import type { AiStatus } from '../api/contracts';
import { api } from '../api/runtime';
import { EmailVerificationCard } from '../auth/EmailVerification';
import { EmptyState, LoadingState } from '../components';
import { spacing } from '../theme';
import { useRemote } from '../trading/hooks';
import { IconButton , Panel } from '../ui/kit';
import type { ChatState } from './chatState';
import { ChatThread } from './ChatThread';
import type { ChatHero } from './ChatThread';
import { ConversationsSheet } from './ConversationsSheet';
import { AiHeader, TerminalStrip } from './terminal';
import type { StripTone } from './terminal';
import { useChat } from './useChat';
import type { Chat } from './useChat';
import { readable, useLayout } from '../ui/layout';
import { AiAside, AiOrb, FocusBar, MarketContextPanel } from './AiAside';

const HERO: ChatHero = {
  tone: 'accent',
  eyebrow: 'AI Assistant · обучение и функции',
  title: 'Разберёмся вместе',
  text: 'Объясню, как устроены функции VeltriX и понятия рынка, и разберу ваш демо-портфель по цифрам. Я вижу только цифры демо-счёта — без почты и имени. Сделки не совершаю и не советую, что покупать.',
  scope: ['Функции VeltriX', 'Понятия рынка', 'Ваш демо-счёт'],
  suggestionsLabel: 'Начните с вопроса',
  suggestions: ['Что такое спред и почему цена покупки выше?', 'Как считается P&L моего демо-портфеля?', 'Что показывает стакан заявок?', 'Почему заявка может исполниться частично?'],
};

/** Shared by Assistant and Support: what the status line says. */
export function stripFor(status: AiStatus, chat: Chat): { tone: StripTone; cells: string[] } {
  const last = lastAnswer(chat.state);
  const tone: StripTone = chat.loadError !== null ? 'off' : status.degraded || last?.source === 'fallback' ? 'warn' : 'live';
  const state = tone === 'off' ? 'Нет связи' : tone === 'warn' ? 'AI с перебоями' : 'AI online';
  const model = status.provider === 'local-imitation' ? 'Локальная имитация' : (status.model ?? status.provider ?? '—');
  // State and today's usage first: on a narrow phone only the model name gets cut (the header names the product).
  return { tone, cells: [state, `${chat.usedToday}/${status.limits.dailyRequests} сегодня`, model] };
}

function lastAnswer(state: ChatState) {
  for (let i = state.messages.length - 1; i >= 0; i -= 1) {
    const message = state.messages[i];
    if (message?.role === 'assistant') return message;
  }
  return null;
}

export function AssistantScreen({ onBack, onOpenSupport, onOpenArticle, draft }: { onBack: () => void; onOpenSupport: () => void; onOpenArticle: (id: string) => void; draft?: string | undefined }) {
  const status = useRemote<AiStatus>(() => api.aiStatus(), []);
  if (status.data !== null && status.data.assistant.reason === 'EMAIL_NOT_VERIFIED') {
    return (
      <KeyboardAvoidingView style={styles.flex} behavior="padding">
        <AiHeader title="AI Assistant" onBack={onBack} />
        <TerminalStrip tone="idle" cells={['Подтвердите почту', 'Assistant']} />
        <ScrollView contentContainerStyle={[styles.content, readable]} keyboardShouldPersistTaps="handled">
          <EmailVerificationCard onVerified={() => void status.reload()} />
        </ScrollView>
      </KeyboardAvoidingView>
    );
  }
  if (status.data === null || !status.data.assistant.available) {
    return (
      <View style={styles.flex}>
        <AiHeader title="AI Assistant" onBack={onBack} />
        {status.data !== null ? (
          <>
            <TerminalStrip tone="idle" cells={['Не подключён', 'Assistant']} />
            <View style={styles.orb}>
              <AiOrb />
            </View>
            <EmptyState
              title="AI Assistant пока не подключён"
              message="Ассистент работает через AI-провайдера на сервере VeltriX, а на этом сервере он ещё не включён. Рынок, торговля и портфель работают как обычно; ответы на вопросы о приложении есть в справке."
              actionLabel="Открыть справку и поддержку"
              onAction={onOpenSupport}
            />
          </>
        ) : status.error !== null ? (
          <EmptyState title="Не удалось связаться с сервером" message={describeError(status.error)} actionLabel="Повторить" onAction={() => void status.reload()} />
        ) : (
          <LoadingState />
        )}
      </View>
    );
  }
  return <AssistantChat status={status.data} onBack={onBack} onOpenArticle={onOpenArticle} draft={draft} />;
}

function AssistantChat({ status, onBack, onOpenArticle, draft }: { status: AiStatus; onBack: () => void; onOpenArticle: (id: string) => void; draft?: string | undefined }) {
  const chat = useChat('assistant', status.limits.usedRequests);
  const [sheet, setSheet] = useState(false);
  const strip = stripFor(status, chat);
  const { desktop } = useLayout();
  const thread = chat.loading ? (
    <LoadingState message="Загружаем диалоги…" />
  ) : chat.loadError !== null ? (
    <EmptyState title="Не удалось загрузить диалоги" message={describeError(chat.loadError)} actionLabel="Повторить" onAction={chat.reload} />
  ) : (
    <ChatThread product="assistant" chat={chat} status={status} hero={HERO} disclaimer="Ответы AI могут ошибаться · не инвестиционный совет · торговля только DEMO" onOpenArticle={onOpenArticle} draft={draft} />
  );
  if (desktop) {
    // Computer: the dialog in the middle, the dialog history and the market context the model sees on the right.
    return (
      <KeyboardAvoidingView style={styles.flex} behavior="padding">
        <AiHeader title="AI Assistant" subtitle="Рынок, функции VeltriX и ваш демо-портфель" onBack={onBack} />
        <TerminalStrip tone={strip.tone} cells={strip.cells}>
          <FocusBar />
        </TerminalStrip>
        <View style={styles.desk}>
          <Panel style={styles.deskChat} padded={false} fill glow>
            {thread}
          </Panel>
          <AiAside chat={chat}>
            <MarketContextPanel />
          </AiAside>
        </View>
      </KeyboardAvoidingView>
    );
  }
  return (
    <KeyboardAvoidingView style={styles.flex} behavior="padding">
      <AiHeader
        title="AI Assistant"
        onBack={onBack}
        right={
          <View style={styles.actions}>
            <IconButton icon="history" label="Диалоги" onPress={() => setSheet(true)} />
            <IconButton icon="add" label="Новый диалог" onPress={chat.startNew} />
          </View>
        }
      />
      <TerminalStrip tone={strip.tone} cells={strip.cells}>
        <FocusBar />
      </TerminalStrip>
      {chat.loading ? (
        <LoadingState message="Загружаем диалоги…" />
      ) : chat.loadError !== null ? (
        <EmptyState title="Не удалось загрузить диалоги" message={describeError(chat.loadError)} actionLabel="Повторить" onAction={chat.reload} />
      ) : (
        <ChatThread product="assistant" chat={chat} status={status} hero={HERO} disclaimer="Ответы AI могут ошибаться · не инвестиционный совет · торговля только DEMO" onOpenArticle={onOpenArticle} draft={draft} />
      )}
      <ConversationsSheet visible={sheet} onClose={() => setSheet(false)} chat={chat} title="AI Assistant" />
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  actions: { flexDirection: 'row', gap: 4 },
  content: { padding: spacing.lg, gap: spacing.md },
  orb: { alignItems: 'center', marginTop: spacing.xl },
  desk: { flex: 1, flexDirection: 'row', gap: spacing.md, padding: spacing.md, width: '100%', maxWidth: 1480, alignSelf: 'center', minHeight: 0 },
  deskChat: { flex: 1, minWidth: 0 },
});
