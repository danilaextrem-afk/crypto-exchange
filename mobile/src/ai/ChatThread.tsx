import { AiOrb } from './AiAside';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { useEffect, useMemo, useState } from 'react';
import { FlatList, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { AiFeedback, AiMessageView, AiProduct, AiStatus, HelpArticleSummary } from '../api/contracts';
import { api } from '../api/runtime';
import { Button } from '../components';
import { colors, radius, sizes, spacing, typography } from '../theme';
import { useNow } from '../trading/hooks';
import { Banner } from '../ui/kit';
import { tapHaptic } from '../ui/motion';
import { chatItems, isSending, ticketDraftFromChat } from './chatState';
import type { ChatItem, PendingMessage } from './chatState';
import { clock, Mono, TypingDots, useKeyboardVisible } from './terminal';
import type { Chat } from './useChat';

export interface ChatHero {
  /** Colour of the product mark: lime for Assistant, mint for Support. */
  readonly tone?: 'accent' | 'mint';
  readonly eyebrow: string;
  readonly title: string;
  readonly text: string;
  readonly scope: readonly string[];
  readonly suggestionsLabel: string;
  readonly suggestions: readonly string[];
}

interface Props {
  readonly product: AiProduct;
  readonly chat: Chat;
  readonly status: AiStatus;
  readonly hero: ChatHero;
  readonly disclaimer: string;
  /** Text to put into the composer once (e.g. «What does this error mean?» from another screen). */
  readonly draft?: string | undefined;
  readonly onOpenArticle?: (id: string) => void;
  /** Support only: hand the question to a person (opens a ticket draft). */
  readonly onEscalate?: (draft: { subject: string; message: string }) => void;
}

/** The tick before each answer's author: lime = Assistant, ice white = Support, amber = help-center fallback. */
const ruleColor = (product: AiProduct, message: AiMessageView): string =>
  message.source === 'fallback' ? colors.warning : product === 'assistant' ? colors.accent : colors.textPrimary;

export function ChatThread({ product, chat, status, hero, disclaimer, draft, onOpenArticle, onEscalate }: Props) {
  const [text, setText] = useState(draft ?? '');
  useEffect(() => {
    if (draft !== undefined && draft !== '') setText(draft);
  }, [draft]);
  // A question put in by another screen or by a link: say so until the user sends or edits it.
  // A link can carry any text; the user reads it first, and nothing is sent without a tap.
  const prefilled = draft !== undefined && draft !== '' && text === draft;
  const items = useMemo(() => chatItems(chat.state), [chat.state]);
  const sending = isSending(chat.state);
  const insets = useSafeAreaInsets();
  const keyboard = useKeyboardVisible();
  const max = status.limits.maxInputChars;
  const length = [...text].length;
  const canSend = text.trim() !== '' && !sending && length <= max;
  const submit = (value: string) => {
    if (value.trim() === '' || sending) return;
    chat.send(value);
    setText('');
  };

  const renderItem = ({ item }: { item: ChatItem }) => {
    if (item.kind === 'typing') return <TypingRow product={product} startedAt={item.startedAt} />;
    if (item.kind === 'pending') return <QuestionRow pending={item.pending} chat={chat} />;
    if (item.message.role === 'user') return <QuestionRow message={item.message} chat={chat} />;
    const message = item.message;
    const escalate =
      product === 'support' && message.escalate && onEscalate !== undefined && item.question !== null
        ? () => onEscalate(ticketDraftFromChat(item.question ?? '', message.content, chat.state.conversationId, message.articles[0]?.title ?? null))
        : undefined;
    return <AnswerCard product={product} message={message} onOpenArticle={onOpenArticle} onEscalate={escalate} />;
  };

  return (
    <View style={styles.root}>
      {chat.notice !== null ? (
        <View style={styles.notice}>
          <Banner tone="warning" title={chat.notice} />
        </View>
      ) : null}
      {items.length === 0 ? (
        <ScrollView contentContainerStyle={styles.heroWrap} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag">
          <Hero hero={hero} disabled={sending} onPick={submit} />
        </ScrollView>
      ) : (
        <FlatList
          inverted
          data={items}
          keyExtractor={(item) => item.key}
          renderItem={renderItem}
          contentContainerStyle={styles.list}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
        />
      )}
      {product === 'support' && onOpenArticle !== undefined ? <LikelyArticles text={text} onOpen={onOpenArticle} /> : null}
      {prefilled ? (
        <View style={styles.prefilled} accessibilityRole="alert">
          <MaterialIcons name="info-outline" size={16} color={colors.textSecondary} />
          <Text style={[typography.caption, styles.prefilledText]}>
            Вопрос подставлен автоматически. Прочитайте его перед отправкой. Не вводите пароли, коды и сид-фразы — AI их не спрашивает.
          </Text>
        </View>
      ) : null}
      <View style={[styles.composer, { paddingBottom: keyboard ? spacing.sm : Math.max(insets.bottom, spacing.sm) }]}>
        <View style={styles.inputShell}>
          <TextInput
            accessibilityLabel="Сообщение"
            value={text}
            onChangeText={setText}
            placeholder={product === 'assistant' ? 'Спросите о рынке или функциях VeltriX…' : 'Опишите, что случилось…'}
            placeholderTextColor={colors.textTertiary}
            multiline
            maxLength={max}
            style={styles.input}
            textAlignVertical="top"
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Отправить"
            accessibilityState={{ disabled: !canSend, busy: sending }}
            disabled={!canSend}
            onPress={() => submit(text)}
            hitSlop={6}
            style={({ pressed }) => [styles.send, !canSend && styles.sendOff, pressed && canSend && styles.sendPressed]}
          >
            <MaterialIcons name="arrow-upward" size={22} color={canSend ? colors.onSheet : colors.textDisabled} />
          </Pressable>
        </View>
        <View style={styles.metaRow}>
          <Text style={[styles.meta, styles.metaText]} numberOfLines={2}>
            {length > max * 0.8 ? `${length}/${max} · ` : ''}
            {disclaimer}
          </Text>
          <LanguageSwitch value={chat.language} onChange={chat.setLanguage} />
        </View>
      </View>
    </View>
  );
}

function Hero({ hero, disabled, onPick }: { hero: ChatHero; disabled: boolean; onPick: (text: string) => void }) {
  return (
    <View style={styles.hero}>
      <AiOrb tone={hero.tone ?? 'accent'} />
      <Mono color={colors.textSecondary}>{hero.eyebrow}</Mono>
      <Text accessibilityRole="header" style={[typography.display, styles.heroTitle]}>
        {hero.title}
      </Text>
      <Text style={[typography.body, styles.secondary]}>{hero.text}</Text>
      <View style={styles.scopeRow}>
        {hero.scope.map((item) => (
          <View key={item} style={styles.scope}>
            <Text style={[typography.caption, styles.scopeText]}>{item}</Text>
          </View>
        ))}
      </View>
      <View style={styles.suggestionsLabel}>
        <View style={styles.tick} />
        <Mono color={colors.textSecondary}>{hero.suggestionsLabel}</Mono>
      </View>
      {hero.suggestions.map((suggestion, i) => (
        <Pressable
          key={suggestion}
          accessibilityRole="button"
          accessibilityLabel={suggestion}
          disabled={disabled}
          onPress={() => onPick(suggestion)}
          style={({ pressed }) => [styles.suggestion, pressed && styles.pressed]}
        >
          <Text style={styles.suggestionIndex}>{String(i + 1).padStart(2, '0')}</Text>
          <Text style={[typography.bodyStrong, styles.suggestionText]}>{suggestion}</Text>
          <View style={styles.suggestionGo}>
            <MaterialIcons name="north-east" size={16} color={colors.textPrimary} />
          </View>
        </Pressable>
      ))}
    </View>
  );
}

function QuestionRow({ message, pending, chat }: { message?: AiMessageView; pending?: PendingMessage; chat: Chat }) {
  const failed = pending?.status === 'failed';
  const label = pending === undefined ? `ВЫ · ${clock(message?.createdAt ?? Date.now())}` : failed ? 'НЕ ОТПРАВЛЕНО' : 'ОТПРАВЛЕНО · ЖДЁМ ОТВЕТ';
  const error = pending?.error ?? null;
  return (
    <View style={styles.question}>
      <Mono color={failed ? colors.negative : colors.textTertiary} style={styles.questionLabel}>
        {label}
      </Mono>
      <View style={[styles.questionBox, failed && styles.questionFailed]}>
        <Text selectable style={[typography.body, failed ? styles.primary : styles.onLime]}>
          {message?.content ?? pending?.text}
        </Text>
      </View>
      {failed && pending !== undefined ? (
        <View style={styles.failed}>
          <Text style={[typography.caption, styles.failedText]}>{error?.message ?? 'Сообщение не отправлено.'}</Text>
          <View style={styles.failedActions}>
            {error?.retryable !== false ? <SmallAction label="Повторить" icon="refresh" onPress={() => chat.retry(pending.localId)} /> : null}
            {error?.newDialog === true ? <SmallAction label="Новый диалог" icon="add" onPress={chat.startNew} /> : null}
            <SmallAction label="Удалить" icon="close" onPress={() => chat.discard(pending.localId)} />
          </View>
        </View>
      ) : null}
    </View>
  );
}

function SmallAction({ label, icon, onPress }: { label: string; icon: keyof typeof MaterialIcons.glyphMap; onPress: () => void }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} hitSlop={8} style={({ pressed }) => [styles.smallAction, pressed && styles.pressed]}>
      <MaterialIcons name={icon} size={16} color={colors.textPrimary} />
      <Text style={[typography.caption, styles.primary]}>{label}</Text>
    </Pressable>
  );
}

function AnswerCard({ product, message, onOpenArticle, onEscalate }: { product: AiProduct; message: AiMessageView; onOpenArticle?: ((id: string) => void) | undefined; onEscalate?: (() => void) | undefined }) {
  const fallback = message.source === 'fallback';
  const who = fallback ? 'СПРАВОЧНЫЙ ЦЕНТР' : product === 'assistant' ? 'VELTRIX AI' : 'AI SUPPORT';
  return (
    <View style={styles.answer}>
      <View style={styles.answerBody}>
        <View style={styles.answerHead}>
          <View style={styles.who}>
            <View style={[styles.tick, { backgroundColor: ruleColor(product, message) }]} />
            <Mono color={fallback ? colors.warning : colors.textSecondary}>{who}</Mono>
          </View>
          <Mono>{clock(message.createdAt)}</Mono>
        </View>
        {fallback ? <Text style={[typography.caption, styles.fallbackNote]}>Справочный центр · AI не ответил</Text> : null}
        <Text selectable style={[typography.body, styles.primary]}>
          {message.content}
        </Text>
        {message.articles.length > 0 ? (
          <View style={styles.refs}>
            <Mono>Справка</Mono>
            {message.articles.map((article) => (
              <Pressable
                key={article.id}
                accessibilityRole={onOpenArticle !== undefined ? 'button' : undefined}
                accessibilityLabel={`Статья: ${article.title}`}
                disabled={onOpenArticle === undefined}
                onPress={() => onOpenArticle?.(article.id)}
                style={({ pressed }) => [styles.ref, pressed && styles.pressed]}
              >
                <MaterialIcons name="article" size={16} color={colors.textPrimary} />
                <Text numberOfLines={1} style={[typography.caption, styles.refText]}>
                  {article.title}
                </Text>
              </Pressable>
            ))}
          </View>
        ) : null}
        {onEscalate !== undefined ? <Button label="Создать обращение в поддержку" variant="secondary" compact onPress={onEscalate} style={styles.escalate} /> : null}
        <FeedbackRow message={message} />
      </View>
    </View>
  );
}

/**
 * 👍/👎 under an answer: a quality signal for the operator (GET /v1/ops/ai → feedback). Optimistic:
 * the choice shows at once and is rolled back with a short note if the server did not save it.
 * Tapping the chosen one again clears it.
 */
function FeedbackRow({ message }: { message: AiMessageView }) {
  const [value, setValue] = useState<AiFeedback | null>(message.feedback ?? null);
  const [note, setNote] = useState<string | null>(null);
  const choose = (next: AiFeedback) => {
    const previous = value;
    const target = previous === next ? null : next;
    setValue(target);
    setNote(null);
    api.rateAiMessage(message.id, target ?? 'none').catch(() => {
      setValue(previous);
      setNote('Оценка не сохранилась — нет связи');
    });
  };
  const button = (kind: AiFeedback, icon: 'thumb-up' | 'thumb-down', outline: 'thumb-up-off-alt' | 'thumb-down-off-alt', label: string) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: value === kind }}
      onPressIn={() => tapHaptic('light')}
      onPress={() => choose(kind)}
      hitSlop={8}
      style={({ pressed }) => [styles.rate, pressed && styles.pressed]}
    >
      <MaterialIcons name={value === kind ? icon : outline} size={18} color={value === kind ? colors.textPrimary : colors.textTertiary} />
    </Pressable>
  );
  return (
    <View style={styles.rateRow}>
      {button('up', 'thumb-up', 'thumb-up-off-alt', 'Полезный ответ')}
      {button('down', 'thumb-down', 'thumb-down-off-alt', 'Бесполезный или неверный ответ')}
      {note !== null ? <Text style={[typography.caption, styles.rateNote]}>{note}</Text> : value !== null ? <Text style={[typography.caption, styles.rateNote]}>Спасибо, учтём</Text> : null}
    </View>
  );
}

function TypingRow({ product, startedAt }: { product: AiProduct; startedAt: number }) {
  const now = useNow(1_000);
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1_000));
  return (
    <View style={styles.answer} accessibilityLiveRegion="polite">
      <View style={styles.answerBody}>
        <View style={styles.answerHead}>
          <View style={styles.who}>
            <View style={[styles.tick, { backgroundColor: product === 'assistant' ? colors.accent : colors.textPrimary }]} />
            <Mono color={colors.textSecondary}>{product === 'assistant' ? 'VELTRIX AI · ГОТОВИТ ОТВЕТ' : 'AI SUPPORT · ГОТОВИТ ОТВЕТ'}</Mono>
          </View>
          <Mono>{`${seconds} с`}</Mono>
        </View>
        <TypingDots color={product === 'assistant' ? colors.accent : colors.textPrimary} />
        {seconds >= 12 ? (
          <Text style={[typography.caption, styles.secondary]}>Развёрнутые ответы готовятся до 30 секунд. Ответ сохранится в диалоге, даже если свернуть приложение.</Text>
        ) : null}
      </View>
    </View>
  );
}

/** Support: while the user describes a problem, the matching help articles appear above the input. */
function LikelyArticles({ text, onOpen }: { text: string; onOpen: (id: string) => void }) {
  const [matches, setMatches] = useState<HelpArticleSummary[]>([]);
  const query = text.trim();
  useEffect(() => {
    if (query.length < 12) {
      setMatches([]);
      return;
    }
    let alive = true;
    const timer = setTimeout(() => {
      api
        .articles(query.slice(0, 200))
        .then((found) => {
          if (alive) setMatches(found.slice(0, 2));
        })
        .catch(() => {
          if (alive) setMatches([]);
        });
    }, 450);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [query]);
  if (matches.length === 0) return null;
  return (
    <View style={styles.likely}>
      <Mono style={styles.likelyLabel}>Похоже на</Mono>
      <ScrollView horizontal style={styles.likelyList} showsHorizontalScrollIndicator={false} contentContainerStyle={styles.likelyRow} keyboardShouldPersistTaps="handled">
        {matches.map((m) => (
          <Pressable key={m.id} accessibilityRole="button" accessibilityLabel={`Статья: ${m.title}`} onPress={() => onOpen(m.id)} style={({ pressed }) => [styles.ref, pressed && styles.pressed]}>
            <MaterialIcons name="article" size={16} color={colors.textPrimary} />
            <Text numberOfLines={1} style={[typography.caption, styles.refText]}>
              {m.title}
            </Text>
          </Pressable>
        ))}
      </ScrollView>
    </View>
  );
}

const LANGUAGES = [
  { value: 'auto', label: 'Авто', hint: 'Отвечать на языке вопроса' },
  { value: 'ru', label: 'RU', hint: 'Отвечать по-русски' },
  { value: 'en', label: 'EN', hint: 'Answer in English' },
] as const;

/** Reply language: Auto (language of the question), Russian or English. Shared by both AI products. */
function LanguageSwitch({ value, onChange }: { value: Chat['language']; onChange: Chat['setLanguage'] }) {
  return (
    <View style={styles.lang} accessibilityRole="radiogroup" accessibilityLabel="Язык ответа ИИ">
      {LANGUAGES.map((l) => {
        const on = l.value === value;
        return (
          <Pressable
            key={l.value}
            accessibilityRole="radio"
            accessibilityState={{ selected: on }}
            accessibilityLabel={l.hint}
            onPress={() => {
              tapHaptic();
              onChange(l.value);
            }}
            hitSlop={{ top: 8, bottom: 8, left: 2, right: 2 }}
            style={[styles.langItem, on && styles.langOn]}
          >
            <Text style={[styles.langText, on && styles.langTextOn]}>{l.label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  metaRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  metaText: { flex: 1 },
  lang: { flexDirection: 'row', backgroundColor: colors.blackSheet, borderRadius: radius.pill, borderWidth: 1, borderColor: colors.hairlineStrong, padding: 3 },
  langItem: { minWidth: 42, minHeight: 30, paddingHorizontal: spacing.sm, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center' },
  langOn: { backgroundColor: colors.sheet },
  langText: { fontSize: 12, fontWeight: '700', color: colors.textSecondary },
  langTextOn: { color: colors.onSheet },
  root: { flex: 1 },
  primary: { color: colors.textPrimary },
  secondary: { color: colors.textSecondary },
  pressed: { opacity: 0.72 },
  notice: { paddingHorizontal: sizes.screenPadding, paddingTop: spacing.sm },
  heroWrap: { padding: sizes.screenPadding, paddingBottom: spacing.xl, flexGrow: 1, justifyContent: 'flex-end' },
  hero: { gap: spacing.md },
  heroTitle: { color: colors.textPrimary },
  scopeRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
  scope: { backgroundColor: colors.surfaceHigh, borderRadius: radius.pill, paddingHorizontal: spacing.md, paddingVertical: 5 },
  scopeText: { color: colors.textPrimary, fontWeight: '600' },
  tick: { width: 3, height: 12, borderRadius: 2, backgroundColor: colors.accent },
  who: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  onLime: { color: colors.onSheet },
  suggestionsLabel: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, marginTop: spacing.md },
  suggestion: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, minHeight: sizes.touchTarget + 12, paddingLeft: spacing.lg, paddingRight: spacing.md, paddingVertical: spacing.md, borderRadius: radius.xl, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.hairline },
  suggestionGo: { width: 32, height: 32, borderRadius: 16, backgroundColor: colors.surfaceHigh, alignItems: 'center', justifyContent: 'center' },
  suggestionIndex: { fontSize: 13, fontWeight: '800', color: colors.sheet },
  suggestionText: { flex: 1, color: colors.textPrimary },
  list: { paddingHorizontal: sizes.screenPadding, paddingVertical: spacing.md, gap: spacing.md },
  question: { alignSelf: 'flex-end', maxWidth: '88%', alignItems: 'flex-end', gap: spacing.xs },
  questionLabel: { marginRight: spacing.xs },
  questionBox: { backgroundColor: colors.sheet, borderRadius: radius.xl, borderBottomRightRadius: radius.sm, paddingHorizontal: spacing.lg, paddingVertical: spacing.md },
  questionFailed: { backgroundColor: colors.surface, borderWidth: 1.5, borderColor: colors.negative },
  failed: { alignItems: 'flex-end', gap: spacing.xs },
  failedText: { color: colors.negative, textAlign: 'right' },
  failedActions: { flexDirection: 'row', gap: spacing.sm, flexWrap: 'wrap', justifyContent: 'flex-end' },
  smallAction: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, minHeight: 36, paddingHorizontal: spacing.md, borderRadius: radius.pill, backgroundColor: colors.surfaceHigh },
  answer: { backgroundColor: colors.surface, borderRadius: radius.xl, borderWidth: 1, borderColor: colors.hairline },
  answerBody: { padding: spacing.lg, gap: spacing.sm },
  answerHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: spacing.sm },
  fallbackNote: { color: colors.warning },
  refs: { gap: spacing.xs, marginTop: spacing.xs },
  ref: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, alignSelf: 'flex-start', maxWidth: '100%', minHeight: 34, paddingHorizontal: spacing.md, borderRadius: radius.pill, backgroundColor: colors.surfaceHigh },
  refText: { color: colors.textPrimary, flexShrink: 1, fontWeight: '600' },
  escalate: { alignSelf: 'flex-start', marginTop: spacing.xs },
  prefilled: { flexDirection: 'row', gap: spacing.sm, alignItems: 'flex-start', marginHorizontal: sizes.screenPadding, marginTop: spacing.sm, padding: spacing.md, borderRadius: radius.lg, backgroundColor: colors.surface },
  prefilledText: { flex: 1, color: colors.textSecondary },
  rateRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, marginTop: spacing.xs },
  rate: { width: 38, height: 38, borderRadius: 19, backgroundColor: colors.surfaceHigh, alignItems: 'center', justifyContent: 'center' },
  rateNote: { color: colors.textTertiary, marginLeft: spacing.xs },
  likely: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingHorizontal: sizes.screenPadding, paddingTop: spacing.sm },
  likelyLabel: { flexShrink: 0 },
  likelyList: { flex: 1 },
  likelyRow: { gap: spacing.xs },
  composer: { paddingHorizontal: sizes.screenPadding, paddingTop: spacing.sm, gap: spacing.sm, backgroundColor: colors.background },
  inputShell: { flexDirection: 'row', alignItems: 'flex-end', gap: spacing.sm, backgroundColor: colors.surfaceHigh, borderRadius: 26, paddingLeft: spacing.lg, paddingRight: 6, paddingVertical: 6 },
  input: { flex: 1, minHeight: 40, maxHeight: 132, paddingTop: spacing.sm, paddingBottom: spacing.sm, color: colors.textPrimary, fontSize: 15, lineHeight: 21 },
  send: { width: 44, height: 44, borderRadius: 22, backgroundColor: colors.sheet, alignItems: 'center', justifyContent: 'center' },
  sendOff: { backgroundColor: colors.surface },
  sendPressed: { backgroundColor: colors.sheetPressed },
  meta: { fontSize: 11, lineHeight: 15, color: colors.textTertiary },
});
