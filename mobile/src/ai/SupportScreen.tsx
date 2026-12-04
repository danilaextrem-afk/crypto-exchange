import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { useEffect, useState } from 'react';
import { KeyboardAvoidingView, Linking, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { describeError } from '../api/client';
import type { AiStatus, HelpArticle, HelpArticleSummary, SupportStatus, SupportTicket, TicketCategory } from '../api/contracts';
import { api } from '../api/runtime';
import { Button, EmptyState, LoadingState } from '../components';
import { colors, radius, sizes, spacing, typography } from '../theme';
import { formatDateTime } from '../trading/format';
import { useRemote } from '../trading/hooks';
import { Banner, Card, Chip, IconButton, SectionLabel, Segmented, TextField , Panel } from '../ui/kit';
import { EmailVerificationCard } from '../auth/EmailVerification';
import { stripFor } from './AssistantScreen';
import { ChatThread } from './ChatThread';
import type { ChatHero } from './ChatThread';
import { ConversationsSheet } from './ConversationsSheet';
import { AiHeader, Mono, StatusPill, TerminalStrip } from './terminal';
import { useChat } from './useChat';
import { aiCheck, marketCheck, serverCheck, ticketsCheck } from './diagnostics';
import type { CheckResult, Outcome } from './diagnostics';
import { readable, useLayout } from '../ui/layout';
import { AiAside } from './AiAside';

const HERO: ChatHero = {
  tone: 'mint',
  eyebrow: 'AI Support · помощь по приложению',
  title: 'Что случилось?',
  text: 'Опишите, что делали и что увидели — например, текст ошибки. AI Support предложит шаги по справке VeltriX, а если нужен человек — подготовит обращение в поддержку.',
  scope: ['Ошибки и сбои', 'Аккаунт и вход', 'Демо-торговля'],
  suggestionsLabel: 'Частые вопросы',
  suggestions: ['Приложение пишет «Нет связи», что делать?', 'Почему заявку отклонили?', 'Не получается войти в аккаунт', 'Почему не приходят уведомления?'],
};

const CATEGORY_LABEL: Readonly<Record<string, string>> = { account: 'Аккаунт', trading: 'Торговля', market: 'Рынок', portfolio: 'Портфель', alerts: 'Оповещения', ai: 'AI' };
const CATEGORY_ORDER = ['account', 'trading', 'market', 'portfolio', 'alerts', 'ai'];
const TICKET_CATEGORY: Readonly<Record<string, TicketCategory>> = { account: 'account', trading: 'trading', market: 'market_data', portfolio: 'trading' };

/** Problems people hit most often: one tap to the answer. */
const COMMON: readonly { id: string; icon: keyof typeof MaterialIcons.glyphMap }[] = [
  { id: 'connection-problems', icon: 'wifi-off' },
  { id: 'errors-explained', icon: 'error-outline' },
  { id: 'order-rejected', icon: 'block' },
  { id: 'login-problems', icon: 'lock-outline' },
  { id: 'notifications-help', icon: 'notifications-off' },
  { id: 'ai-limits', icon: 'psychology' },
];

const TICKET_CATEGORIES: readonly { value: TicketCategory; label: string }[] = [
  { value: 'account', label: 'Аккаунт' },
  { value: 'trading', label: 'Торговля' },
  { value: 'market_data', label: 'Данные' },
  { value: 'bug', label: 'Ошибка' },
  { value: 'other', label: 'Другое' },
];

export interface TicketDraft {
  readonly subject: string;
  readonly message: string;
  readonly category?: TicketCategory;
  /** Where the draft came from, shown above the form. */
  readonly origin: string;
}

type SupportTab = 'help' | 'ai' | 'tickets';

export function SupportScreen({ onBack, initialAsk, initialArticle }: { onBack: () => void; initialAsk?: string | undefined; initialArticle?: string | undefined }) {
  const status = useRemote(async () => ({ support: await api.supportStatus(), ai: await api.aiStatus() }), []);
  if (status.data === null) {
    return (
      <View style={styles.flex}>
        <AiHeader title="Поддержка" onBack={onBack} />
        {status.error !== null ? <EmptyState title="Не удалось связаться с сервером" message={describeError(status.error)} actionLabel="Повторить" onAction={() => void status.reload()} /> : <LoadingState />}
      </View>
    );
  }
  return <SupportDesk support={status.data.support} ai={status.data.ai} onBack={onBack} initialAsk={initialAsk} initialArticle={initialArticle} onReload={() => void status.reload()} />;
}

function SupportDesk({
  support,
  ai,
  onBack,
  initialAsk,
  initialArticle,
  onReload,
}: {
  support: SupportStatus;
  ai: AiStatus;
  onBack: () => void;
  initialAsk?: string | undefined;
  initialArticle?: string | undefined;
  onReload: () => void;
}) {
  const aiOn = ai.support.available;
  // AI works on the server, this account only has to confirm its e-mail: show the tab with the code form.
  const needsEmail = ai.support.reason === 'EMAIL_NOT_VERIFIED';
  const aiTab = aiOn || needsEmail;
  const chat = useChat('support', ai.limits.usedRequests);
  const [tab, setTab] = useState<SupportTab>(initialArticle !== undefined ? 'help' : initialAsk !== undefined && aiTab ? 'ai' : 'help');
  const [articleId, setArticleId] = useState<string | null>(initialArticle ?? null);
  const [query, setQuery] = useState(initialAsk !== undefined && !aiOn ? initialAsk.slice(0, 120) : '');
  const [ask, setAsk] = useState<string | undefined>(aiOn ? initialAsk : undefined);
  const [draft, setDraft] = useState<TicketDraft | null>(null);
  const [sheet, setSheet] = useState(false);
  const strip = aiOn
    ? stripFor(ai, chat)
    : needsEmail
      ? { tone: 'idle' as const, cells: ['Подтвердите почту', 'AI Support'] }
      : { tone: 'idle' as const, cells: ['Справка и обращения'] };
  const options: { value: SupportTab; label: string }[] = [{ value: 'help', label: 'Справка' }, ...(aiTab ? [{ value: 'ai' as const, label: 'AI Support' }] : []), { value: 'tickets', label: 'Обращения' }];

  const openArticle = (id: string) => {
    setArticleId(id);
    setTab('help');
  };
  const toTicket = (next: TicketDraft) => {
    setDraft(next);
    setTab('tickets');
  };

  const { desktop } = useLayout();
  const aiThread =
    chat.loading ? (
      <LoadingState message="Загружаем диалоги…" />
    ) : chat.loadError !== null ? (
      <EmptyState title="Не удалось загрузить диалоги" message={describeError(chat.loadError)} actionLabel="Повторить" onAction={chat.reload} />
    ) : (
      <ChatThread
        product="support"
        chat={chat}
        status={ai}
        hero={HERO}
        draft={ask}
        disclaimer="AI Support не просит пароли, коды и сид-фразы · ответы AI могут ошибаться"
        onOpenArticle={openArticle}
        onEscalate={(d) => toTicket({ ...d, category: 'other', origin: 'AI Support' })}
      />
    );
  const pageBody = (
    <ScrollView contentContainerStyle={[styles.content, !desktop && readable]} keyboardShouldPersistTaps="handled">
      {tab === 'ai' && needsEmail ? (
        <EmailVerificationCard onVerified={onReload} />
      ) : tab === 'help' ? (
        <HelpCenter
          query={query}
          setQuery={setQuery}
          articleId={articleId}
          setArticleId={setArticleId}
          aiOn={aiTab}
          onAsk={(text) => {
            setAsk(text);
            setTab('ai');
          }}
          onTicket={toTicket}
        />
      ) : (
        <Tickets status={support} draft={draft} onOpenHelp={() => setTab('help')} />
      )}
    </ScrollView>
  );

  if (desktop) {
    // Computer: sections on the left (help, AI chat, tickets with statuses), the page in the middle,
    // and next to the AI chat — its dialog history.
    const sections: { value: SupportTab; label: string; icon: keyof typeof MaterialIcons.glyphMap; text: string }[] = [
      { value: 'help', label: 'Справка', icon: 'menu-book', text: 'FAQ по категориям и поиск' },
      ...(aiTab ? [{ value: 'ai' as const, label: 'AI Support', icon: 'support-agent' as const, text: aiOn ? 'Чат по справке VeltriX' : 'Подтвердите почту' }] : []),
      { value: 'tickets', label: 'Обращения', icon: 'confirmation-number', text: 'Статусы ваших запросов' },
    ];
    return (
      <KeyboardAvoidingView style={styles.flex} behavior="padding">
        <AiHeader title="Поддержка" subtitle="Помощь по аккаунту, заявкам и техническим вопросам" onBack={onBack} />
        <TerminalStrip tone={strip.tone} cells={strip.cells} />
        <View style={styles.desk}>
          <View style={styles.deskNav} accessibilityRole="tablist" accessibilityLabel="Раздел поддержки">
            {sections.map((section) => {
              const active = tab === section.value;
              return (
                <Pressable
                  key={section.value}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: active }}
                  onPress={() => setTab(section.value)}
                  style={({ hovered }: { pressed: boolean; hovered?: boolean }) => [styles.deskNavItem, active && styles.deskNavActive, hovered && !active && styles.deskNavHover]}
                >
                  <MaterialIcons name={section.icon} size={20} color={active ? colors.positive : colors.textSecondary} />
                  <View style={styles.flex}>
                    <Text style={[typography.bodyStrong, { color: active ? colors.textPrimary : colors.textSecondary }]}>{section.label}</Text>
                    <Text style={[typography.caption, { color: colors.textTertiary }]}>{section.text}</Text>
                  </View>
                </Pressable>
              );
            })}
            <View style={styles.deskNote}>
              <Text style={[typography.micro, { color: colors.textTertiary }]}>Безопасность</Text>
              <Text style={[typography.caption, { color: colors.textSecondary }]}>Поддержка VeltriX никогда не просит пароль, коды из писем, ключи и сид-фразы.</Text>
            </View>
          </View>
          <Panel style={styles.deskMain} padded={false} fill glow={tab === 'ai' && aiOn}>
            {tab === 'ai' && aiOn ? aiThread : pageBody}
          </Panel>
          {tab === 'ai' && aiOn ? <AiAside chat={chat} /> : null}
        </View>
      </KeyboardAvoidingView>
    );
  }

  return (
    <KeyboardAvoidingView style={styles.flex} behavior="padding">
      <AiHeader
        title="Поддержка"
        onBack={onBack}
        right={
          tab === 'ai' ? (
            <View style={styles.actions}>
              <IconButton icon="history" label="Диалоги" onPress={() => setSheet(true)} />
              <IconButton icon="add" label="Новый диалог" onPress={chat.startNew} />
            </View>
          ) : undefined
        }
      />
      <TerminalStrip tone={strip.tone} cells={strip.cells} />
      <View style={styles.tabs}>
        <Segmented options={options} value={tab} onChange={(v) => setTab(v)} accessibilityLabel="Раздел поддержки" />
      </View>
      {tab === 'ai' && aiOn ? aiThread : pageBody}
      <ConversationsSheet visible={sheet} onClose={() => setSheet(false)} chat={chat} title="AI Support" />
    </KeyboardAvoidingView>
  );
}

function HelpCenter({
  query,
  setQuery,
  articleId,
  setArticleId,
  aiOn,
  onAsk,
  onTicket,
}: {
  query: string;
  setQuery: (q: string) => void;
  articleId: string | null;
  setArticleId: (id: string | null) => void;
  aiOn: boolean;
  onAsk: (text: string) => void;
  onTicket: (draft: TicketDraft) => void;
}) {
  const [category, setCategory] = useState('all');
  const [results, setResults] = useState<HelpArticleSummary[] | null>(null);
  const [all, setAll] = useState<HelpArticleSummary[]>([]);
  const [article, setArticle] = useState<HelpArticle | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const timer = setTimeout(() => {
      api
        .articles(query)
        .then((found) => {
          if (!alive) return;
          setResults(found);
          if (query === '') setAll(found);
          setError(null);
        })
        .catch((e: unknown) => {
          if (alive) setError(describeError(e));
        });
    }, 250);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [query]);

  useEffect(() => {
    setArticle(null);
    if (articleId === null) return;
    let alive = true;
    api
      .article(articleId)
      .then((found) => {
        if (alive) setArticle(found);
      })
      .catch((e: unknown) => {
        if (alive) setError(describeError(e));
      });
    return () => {
      alive = false;
    };
  }, [articleId]);

  if (articleId !== null) {
    return (
      <View style={styles.gap}>
        <Pressable accessibilityRole="button" onPress={() => setArticleId(null)} hitSlop={8} style={styles.backLink}>
          <Text style={[typography.caption, styles.primary, styles.bold]}>← К статьям</Text>
        </Pressable>
        {article === null ? (
          error !== null ? <Banner tone="error" title={error} /> : <LoadingState />
        ) : (
          <>
            <Card>
              <Mono color={colors.textSecondary}>{CATEGORY_LABEL[article.category] ?? 'Справка'}</Mono>
              <Text accessibilityRole="header" style={[typography.heading, styles.primary, styles.articleTitle]}>
                {article.title}
              </Text>
              <Text selectable style={[typography.body, styles.secondary]}>
                {article.body}
              </Text>
            </Card>
            <Card>
              <Text style={[typography.bodyStrong, styles.primary]}>Не помогло?</Text>
              <Text style={[typography.caption, styles.secondary, styles.gapBottom]}>
                {aiOn ? 'Опишите ситуацию AI Support или передайте вопрос сотруднику поддержки.' : 'Передайте вопрос сотруднику поддержки.'}
              </Text>
              <View style={styles.gap}>
                {aiOn ? <Button label="Спросить AI Support" onPress={() => onAsk(`Вопрос по статье «${article.title}»: `)} /> : null}
                <Button
                  label="Создать обращение"
                  variant="secondary"
                  onPress={() =>
                    onTicket({
                      subject: article.title.slice(0, 80),
                      message: `Статья справки «${article.title}» не помогла.\n\nЧто случилось: `,
                      category: TICKET_CATEGORY[article.category] ?? 'other',
                      origin: 'справки',
                    })
                  }
                />
              </View>
            </Card>
          </>
        )}
      </View>
    );
  }

  const byId = new Map(all.map((a) => [a.id, a]));
  const common = COMMON.map((c) => ({ ...c, article: byId.get(c.id) })).filter((c) => c.article !== undefined);
  const categories = CATEGORY_ORDER.filter((c) => all.some((a) => a.category === c));
  const list = (results ?? []).filter((r) => category === 'all' || r.category === category);
  return (
    <View>
      <TextField label="Поиск по справке" value={query} onChangeText={setQuery} placeholder="Например: комиссия, нет связи, пароль" returnKeyType="search" />
      {error !== null ? <Banner tone="error" title={error} /> : null}
      {query === '' ? <Diagnostics onOpen={setArticleId} /> : null}
      {query === '' && common.length > 0 ? (
        <>
          <SectionLabel>Частые проблемы</SectionLabel>
          <View style={styles.commonGrid}>
            {common.map((c) => (
              <Pressable key={c.id} accessibilityRole="button" accessibilityLabel={c.article?.title} onPress={() => setArticleId(c.id)} style={({ pressed }) => [styles.common, pressed && styles.pressed]}>
                <View style={styles.commonIcon}><MaterialIcons name={c.icon} size={20} color={colors.onSheet} /></View>
                <Text style={[typography.bodyStrong, styles.primary]} numberOfLines={2}>
                  {c.article?.title}
                </Text>
              </Pressable>
            ))}
          </View>
        </>
      ) : null}
      <SectionLabel>{query === '' ? 'Все статьи' : 'Найдено'}</SectionLabel>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chips}>
        {['all', ...categories].map((c) => (
          <Chip key={c} label={c === 'all' ? 'Все' : (CATEGORY_LABEL[c] ?? c)} selected={category === c} onPress={() => setCategory(c)} />
        ))}
      </ScrollView>
      {results === null ? <LoadingState message="Ищем…" /> : list.length === 0 ? <Text style={[typography.body, styles.secondary]}>Ничего не нашлось. Попробуйте другие слова{aiOn ? ', спросите AI Support' : ''} или создайте обращение.</Text> : null}
      {list.map((r) => (
        <Pressable key={r.id} accessibilityRole="button" accessibilityLabel={r.title} onPress={() => setArticleId(r.id)} style={({ pressed }) => [styles.article, pressed && styles.pressed]}>
          <Mono>{CATEGORY_LABEL[r.category] ?? 'Справка'}</Mono>
          <Text style={[typography.bodyStrong, styles.primary]}>{r.title}</Text>
          <Text style={[typography.caption, styles.secondary]} numberOfLines={2}>
            {r.excerpt}
          </Text>
        </Pressable>
      ))}
    </View>
  );
}

async function settle<T>(p: Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: true, value: await p };
  } catch (error) {
    return { ok: false, error };
  }
}

const CHECK_TONE: Readonly<Record<CheckResult['tone'], { icon: keyof typeof MaterialIcons.glyphMap; color: string; label: string }>> = {
  ok: { icon: 'check-circle', color: colors.positive, label: 'В порядке' },
  warn: { icon: 'error-outline', color: colors.warning, label: 'Внимание' },
  error: { icon: 'cancel', color: colors.negative, label: 'Проблема' },
};

/** «Проверить приложение»: the common problems checked on the real server, with the article for each. */
function Diagnostics({ onOpen }: { onOpen: (id: string) => void }) {
  const [running, setRunning] = useState(false);
  const [results, setResults] = useState<CheckResult[] | null>(null);
  const run = async () => {
    setRunning(true);
    const [me, quotes, ai, support] = await Promise.all([
      settle(api.me()),
      settle(api.quotes().then((r) => ({ total: r.quotes.length, live: r.quotes.filter((q) => q.quote !== null).length }))),
      settle(api.aiStatus()),
      settle(api.supportStatus()),
    ]);
    setResults([serverCheck(me), marketCheck(quotes), aiCheck(ai), ticketsCheck(support)]);
    setRunning(false);
  };
  return (
    <Card style={styles.diag}>
      <View style={styles.diagHead}>
        <View style={styles.commonIcon}><MaterialIcons name="health-and-safety" size={20} color={colors.onSheet} /></View>
        <View style={styles.flex}>
          <Text style={[typography.bodyStrong, styles.primary]}>Диагностика</Text>
          <Text style={[typography.caption, styles.secondary]}>Проверим связь, вход, котировки, AI и обращения на сервере VeltriX.</Text>
        </View>
      </View>
      {results?.map((r) => {
        const t = CHECK_TONE[r.tone];
        return (
          <Pressable
            key={r.id}
            accessibilityRole={r.articleId !== undefined ? 'button' : 'text'}
            accessibilityLabel={`${r.title}: ${t.label}. ${r.text}`}
            disabled={r.articleId === undefined}
            onPress={() => r.articleId !== undefined && onOpen(r.articleId)}
            style={({ pressed }) => [styles.diagRow, pressed && styles.pressed]}
          >
            <MaterialIcons name={t.icon} size={18} color={t.color} />
            <View style={styles.flex}>
              <Text style={[typography.label, styles.primary]}>{r.title}</Text>
              <Text style={[typography.caption, styles.secondary]}>{r.text}</Text>
            </View>
            {r.articleId !== undefined ? <MaterialIcons name="chevron-right" size={18} color={colors.textTertiary} /> : null}
          </Pressable>
        );
      }) ?? null}
      <Button label={running ? 'Проверяем…' : results === null ? 'Проверить приложение' : 'Проверить ещё раз'} variant="secondary" disabled={running} onPress={() => void run()} />
    </Card>
  );
}

const STATUS_VIEW: Readonly<Record<SupportTicket['status'], { label: string; tone: 'accent' | 'warning' | 'negative'; text: string }>> = {
  forwarded: { label: 'Передано', tone: 'accent', text: 'Передано в службу поддержки.' },
  pending: { label: 'Ожидает обработки', tone: 'warning', text: 'Сохранено на сервере. Канал поддержки сейчас не отвечает — отправим автоматически.' },
  failed: { label: 'Не доставлено', tone: 'negative', text: 'Передать обращение не удалось.' },
};

function Tickets({ status, draft, onOpenHelp }: { status: SupportStatus; draft: TicketDraft | null; onOpenHelp: () => void }) {
  const tickets = useRemote<SupportTicket[]>(() => api.tickets(), []);
  const [category, setCategory] = useState<TicketCategory>(draft?.category ?? (draft !== null ? 'other' : 'trading'));
  const [subject, setSubject] = useState(draft?.subject ?? '');
  const [message, setMessage] = useState(draft?.message ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<SupportTicket | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => {
    if (draft === null) return;
    setCategory(draft.category ?? 'other');
    setSubject(draft.subject);
    setMessage(draft.message);
    setSent(null);
  }, [draft]);
  const valid = subject.trim().length >= 3 && message.trim().length >= 10;
  // Phase 9: the server suggests the category from the text; the user can still pick another one.
  const [picked, setPicked] = useState(draft?.category !== undefined && draft.category !== 'other');
  const [suggested, setSuggested] = useState<string | null>(null);
  useEffect(() => {
    const text = `${subject}\n${message}`.trim();
    if (picked || text.length < 8) return;
    const timer = setTimeout(() => {
      api
        .classifySupport(text)
        .then((c) => {
          setCategory(c.category);
          setSuggested(c.label);
        })
        .catch(() => undefined);
    }, 500);
    return () => clearTimeout(timer);
  }, [subject, message, picked]);
  // Honest about who reads it: without a connected helpdesk a ticket waits, nobody answers yet.
  const pendingText = status.operatorConnected
    ? STATUS_VIEW.pending.text
    : 'Обращение сохранено. Ответ появится здесь.';

  if (!status.ticketsEnabled) {
    return (
      <Card>
        <Text style={[typography.heading, styles.primary]}>Обращения в приложении пока не подключены</Text>
        <Text style={[typography.body, styles.secondary, styles.articleTitle]}>
          {status.email !== null ? 'Напишите нам на почту — ответим туда же.' : 'На этом сервере не настроен канал поддержки. Ответы на частые вопросы — в справке.'}
        </Text>
        {status.email !== null ? <Button label={`Написать на ${status.email}`} variant="secondary" onPress={() => void Linking.openURL(`mailto:${status.email}?subject=${encodeURIComponent('VeltriX: вопрос')}`)} /> : null}
      </Card>
    );
  }
  return (
    <View>
      <Card>
        {sent !== null ? (
          <View style={styles.gapBottom}>
            <Banner
              tone="info"
              title={sent.status === 'forwarded' ? 'Обращение передано в поддержку' : status.operatorConnected ? 'Обращение сохранено, отправим при восстановлении связи' : 'Обращение сохранено'}
              message={'Статус обращения доступен в списке ниже.'}
            />
          </View>
        ) : draft !== null && message === draft.message ? (
          <View style={styles.gapBottom}>
            <Banner tone="info" title={`Черновик из ${draft.origin}`} message="Проверьте и дополните текст перед отправкой. Пароли, коды и ключи не добавляйте." />
          </View>
        ) : null}
        {!status.operatorConnected ? (
          <View style={styles.gapBottom}>
            <Banner tone="info" title="Ответы на частые вопросы" message="Обращение и ответ поддержки будут видны в журнале." />
            <Button label="Открыть справку" variant="secondary" compact onPress={onOpenHelp} />
            {status.email !== null ? <Button label="Написать в поддержку" variant="secondary" compact onPress={() => void Linking.openURL(`mailto:${status.email}`)} /> : null}
          </View>
        ) : null}
        <Text style={[typography.label, styles.secondary, styles.gapBottom]}>Тема обращения</Text>
        {suggested !== null && !picked ? <Text style={[typography.caption, styles.secondary, styles.gapBottom]}>Категория определена по тексту: {suggested}. Можно выбрать другую.</Text> : null}
        <View style={styles.categoryRow}>
          {TICKET_CATEGORIES.map((c) => (
            <Chip
              key={c.value}
              label={c.label}
              selected={category === c.value}
              onPress={() => {
                setCategory(c.value);
                setPicked(true);
              }}
            />
          ))}
        </View>
        <TextField label="Кратко" value={subject} onChangeText={setSubject} maxLength={120} />
        <TextField label="Что случилось" value={message} onChangeText={setMessage} maxLength={4000} multiline hint="Не пишите пароли, коды и данные карт — мы их никогда не спрашиваем." />
        {error !== null ? (
          <View style={styles.gapBottom}>
            <Banner tone="error" title={error} />
          </View>
        ) : null}
        <Button
          label="Отправить"
          disabled={!valid}
          loading={busy}
          onPress={() => {
            setBusy(true);
            setError(null);
            api
              .createTicket({ category, subject: subject.trim(), message: message.trim() })
              .then((ticket) => {
                setSent(ticket);
                setSubject('');
                setMessage('');
                void tickets.reload();
              })
              .catch((e: unknown) => setError(describeError(e)))
              .finally(() => setBusy(false));
          }}
        />
      </Card>
      {tickets.data !== null && tickets.data.length > 0 ? (
        <>
          <View style={styles.between}>
            <SectionLabel>Мои обращения</SectionLabel>
            <Button label="Обновить" variant="ghost" compact loading={tickets.refreshing} onPress={() => void tickets.reload()} />
          </View>
          {tickets.error !== null ? <Banner tone="error" title="Не удалось обновить обращения" /> : null}
          {tickets.data.map((t) => {
            const view = t.staffReply !== undefined ? { label: 'Есть ответ', tone: 'accent', text: 'Поддержка ответила на обращение.' } : STATUS_VIEW[t.status] ?? STATUS_VIEW.pending;
            const expanded = open === t.id;
            return (
              <Pressable key={t.id} accessibilityRole="button" accessibilityState={{ expanded }} accessibilityLabel={`${t.subject}, ${view.label}`} onPress={() => setOpen(expanded ? null : t.id)}>
                <Card style={styles.ticket}>
                  <View style={styles.between}>
                    <Text style={[typography.bodyStrong, styles.primary, styles.flexShrink]} numberOfLines={expanded ? undefined : 1}>
                      {t.subject}
                    </Text>
                    <StatusPill label={view.label} tone={view.tone === 'accent' ? 'live' : view.tone === 'warning' ? 'warn' : 'off'} dot onGraphite />
                  </View>
                  <Text style={[typography.caption, styles.secondary]}>{t.staffReply === undefined && t.status === 'pending' ? pendingText : view.text}</Text>
                  <Mono>{`${formatDateTime(t.createdAt)} · ${t.id.slice(0, 12)}`}</Mono>
                  {expanded ? (
                    <Text selectable style={[typography.body, styles.secondary, styles.ticketText]}>
                      {t.message}
                    </Text>
                  ) : null}
                  {expanded && t.staffReply !== undefined ? (
                    <View style={styles.gapBottom}>
                      <Text style={[typography.bodyStrong, styles.primary]}>Ответ поддержки</Text>
                      <Text selectable style={[typography.body, styles.secondary]}>{t.staffReply}</Text>
                    </View>
                  ) : null}
                  {t.status === 'failed' && status.email !== null ? <Button label={`Написать на ${status.email}`} variant="secondary" compact onPress={() => void Linking.openURL(`mailto:${status.email}?subject=${encodeURIComponent(`VeltriX: ${t.subject}`)}`)} /> : null}
                </Card>
              </Pressable>
            );
          })}
        </>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  diag: { gap: spacing.sm, marginTop: spacing.md },
  diagHead: { flexDirection: 'row', gap: spacing.md, alignItems: 'flex-start' },
  diagRow: { flexDirection: 'row', gap: spacing.sm, alignItems: 'flex-start', paddingVertical: spacing.xs, minHeight: 44 },
  desk: { flex: 1, flexDirection: 'row', gap: spacing.md, padding: spacing.md, width: '100%', maxWidth: 1480, alignSelf: 'center', minHeight: 0 },
  deskNav: { width: 240, gap: spacing.xs },
  deskNavItem: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, padding: spacing.md, borderRadius: radius.md, borderWidth: 1, borderColor: 'transparent' },
  deskNavActive: { backgroundColor: colors.positiveMuted, borderColor: 'rgba(59, 224, 161, 0.3)' },
  deskNavHover: { backgroundColor: colors.surface },
  deskNote: { marginTop: spacing.lg, gap: spacing.xs, padding: spacing.md, borderRadius: radius.md, borderWidth: 1, borderColor: colors.hairlineStrong },
  deskMain: { flex: 1, minWidth: 0 },
  flex: { flex: 1 },
  flexShrink: { flexShrink: 1 },
  actions: { flexDirection: 'row', gap: 4 },
  tabs: { paddingHorizontal: sizes.screenPadding, paddingTop: spacing.md, paddingBottom: spacing.xs },
  content: { padding: sizes.screenPadding, paddingBottom: spacing.xxl },
  primary: { color: colors.textPrimary },
  secondary: { color: colors.textSecondary },
  pressed: { opacity: 0.72 },
  gap: { gap: spacing.sm },
  gapBottom: { marginBottom: spacing.sm },
  backLink: { minHeight: 36, alignSelf: 'flex-start', justifyContent: 'center', paddingHorizontal: spacing.md, borderRadius: radius.pill, backgroundColor: colors.surfaceHigh },
  articleTitle: { marginTop: spacing.xs, marginBottom: spacing.sm },
  commonGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm, marginBottom: spacing.sm },
  common: { flexGrow: 1, flexBasis: '46%', minHeight: 96, gap: spacing.sm, padding: spacing.md, borderRadius: radius.xl, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.hairline },
  commonIcon: { width: 36, height: 36, borderRadius: 18, backgroundColor: colors.sheet, alignItems: 'center', justifyContent: 'center' },
  bold: { fontWeight: '700' },
  chips: { gap: spacing.xs, paddingBottom: spacing.md },
  categoryRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs, marginBottom: spacing.md },
  article: { gap: 4, padding: spacing.lg, marginBottom: spacing.sm, borderRadius: radius.xl, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.hairline },
  ticket: { marginBottom: spacing.sm, gap: spacing.xs },
  ticketText: { marginTop: spacing.xs },
  between: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: spacing.sm },
});
