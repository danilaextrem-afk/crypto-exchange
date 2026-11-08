import { ApiError } from '../api/client';
import type { AiMessageView, AiReply } from '../api/contracts';

/**
 * Chat state shared by AI Assistant and AI Support: messages stored on the server plus messages
 * still on their way (or failed). Pure functions only — no React Native — so it is tested in Node
 * (src/ai/__tests__/chatState.test.ts).
 *
 * A message being sent carries a `clientMessageId` (its local id). Retrying uses the same id, and
 * the server returns the stored exchange instead of asking the AI again (`replayed: true`), so a
 * retry after a lost connection never duplicates a question or spends the limit twice.
 */

export interface PendingMessage {
  /** Also the clientMessageId sent to the server. */
  readonly localId: string;
  readonly text: string;
  readonly status: 'sending' | 'failed';
  /** Shown under a failed message. */
  readonly error: SendFailure | null;
  /** When the current attempt started (for the "preparing the answer · 6 s" indicator). */
  readonly startedAt: number;
}

export interface ChatState {
  /** null = a new dialog that the server does not know yet (it is created with the first message). */
  readonly conversationId: string | null;
  /** From the server, oldest first. */
  readonly messages: readonly AiMessageView[];
  readonly pending: readonly PendingMessage[];
}

export const emptyChat: ChatState = { conversationId: null, messages: [], pending: [] };

export type ChatAction =
  | { readonly type: 'open'; readonly conversationId: string | null; readonly messages: readonly AiMessageView[] }
  | { readonly type: 'created'; readonly conversationId: string }
  | { readonly type: 'send'; readonly localId: string; readonly text: string; readonly now: number }
  | { readonly type: 'sent'; readonly localId: string; readonly reply: AiReply }
  | { readonly type: 'failed'; readonly localId: string; readonly error: SendFailure }
  | { readonly type: 'retry'; readonly localId: string; readonly now: number }
  | { readonly type: 'discard'; readonly localId: string };

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case 'open':
      return { conversationId: action.conversationId, messages: action.messages, pending: [] };
    case 'created':
      return { ...state, conversationId: action.conversationId };
    case 'send':
      return { ...state, pending: [...state.pending, { localId: action.localId, text: action.text, status: 'sending', error: null, startedAt: action.now }] };
    case 'sent': {
      // A replayed answer may already be on screen (the list was reloaded meanwhile): add only new ids.
      const known = new Set(state.messages.map((m) => m.id));
      const fresh = [action.reply.userMessage, action.reply.reply].filter((m) => !known.has(m.id));
      return { ...state, messages: [...state.messages, ...fresh], pending: state.pending.filter((p) => p.localId !== action.localId) };
    }
    case 'failed':
      return { ...state, pending: state.pending.map((p) => (p.localId === action.localId ? { ...p, status: 'failed', error: action.error } : p)) };
    case 'retry':
      return { ...state, pending: state.pending.map((p) => (p.localId === action.localId ? { ...p, status: 'sending', error: null, startedAt: action.now } : p)) };
    case 'discard':
      return { ...state, pending: state.pending.filter((p) => p.localId !== action.localId) };
  }
}

export type ChatItem =
  | { readonly kind: 'message'; readonly key: string; readonly message: AiMessageView; readonly question: string | null }
  | { readonly kind: 'pending'; readonly key: string; readonly pending: PendingMessage }
  | { readonly kind: 'typing'; readonly key: string; readonly startedAt: number };

/**
 * Rows for an inverted list (newest first): the "preparing the answer" row while something is being
 * sent, then local messages, then stored ones. An answer carries the question it answers (for the
 * support ticket draft).
 */
export function chatItems(state: ChatState): ChatItem[] {
  const items: ChatItem[] = [];
  const sending = state.pending.filter((p) => p.status === 'sending');
  if (sending.length > 0) items.push({ kind: 'typing', key: 'typing', startedAt: Math.min(...sending.map((p) => p.startedAt)) });
  for (let i = state.pending.length - 1; i >= 0; i -= 1) {
    const pending = state.pending[i];
    if (pending !== undefined) items.push({ kind: 'pending', key: `p-${pending.localId}`, pending });
  }
  for (let i = state.messages.length - 1; i >= 0; i -= 1) {
    const message = state.messages[i];
    if (message === undefined) continue;
    const before = state.messages[i - 1];
    const question = message.role === 'assistant' && before?.role === 'user' ? before.content : null;
    items.push({ kind: 'message', key: message.id, message, question });
  }
  return items;
}

export const isSending = (state: ChatState): boolean => state.pending.some((p) => p.status === 'sending');

export interface SendFailure {
  /** One short sentence for the user. */
  readonly message: string;
  /** false = repeating now cannot help (daily limit, AI switched off, dialog full). */
  readonly retryable: boolean;
  /** Try again automatically after this long (the previous answer is still being prepared, or a short limit). */
  readonly autoRetryMs: number | null;
  /** The dialog is full: offer a new one. */
  readonly newDialog: boolean;
}

/** Turns a failed send into what the chat shows. Never leaks technical details. */
export function describeSendFailure(error: unknown, now: number = Date.now()): SendFailure {
  if (!(error instanceof ApiError)) return { message: 'Не удалось отправить сообщение.', retryable: true, autoRetryMs: null, newDialog: false };
  if (error.isOffline) return { message: 'Нет связи с сервером. Сообщение не отправлено.', retryable: true, autoRetryMs: null, newDialog: false };
  const details = error.details ?? {};
  const limit = typeof details.limit === 'string' ? details.limit : null;
  const retryAfter = typeof details.retryAfterMs === 'number' && Number.isFinite(details.retryAfterMs) ? details.retryAfterMs : null;
  if (error.code === 'AI_LIMIT_REACHED') {
    if (limit === 'USER_BUSY') return { message: 'Предыдущий ответ ещё готовится…', retryable: true, autoRetryMs: 3_000, newDialog: false };
    if (limit === 'USER_RATE') {
      const seconds = Math.max(1, Math.ceil((retryAfter ?? 10_000) / 1_000));
      return { message: `Слишком много сообщений подряд. Повторим через ${seconds} с.`, retryable: true, autoRetryMs: seconds * 1_000, newDialog: false };
    }
    if (limit === 'SERVER_BUSY') return { message: 'AI сейчас занят. Повторим через несколько секунд.', retryable: true, autoRetryMs: 4_000, newDialog: false };
    const until = retryAfter !== null ? new Date(now + retryAfter) : null;
    const time = until !== null ? `${String(until.getHours()).padStart(2, '0')}:${String(until.getMinutes()).padStart(2, '0')}` : null;
    return {
      message: limit === 'GLOBAL_DAILY' ? 'AI на сегодня недоступен: исчерпан общий дневной бюджет.' : `Дневной лимит вопросов к AI исчерпан${time !== null ? ` — обновится в ${time}` : ''}.`,
      retryable: false,
      autoRetryMs: null,
      newDialog: false,
    };
  }
  if (error.code === 'LIMIT_REACHED' && limit === 'CONVERSATION_FULL') return { message: 'Диалог заполнен. Продолжите в новом диалоге.', retryable: false, autoRetryMs: null, newDialog: true };
  if (error.code === 'AI_UNAVAILABLE') return { message: 'AI отключён на сервере. Справка и обращения работают.', retryable: false, autoRetryMs: null, newDialog: false };
  if (error.code === 'INVALID_REQUEST') return { message: 'Сообщение не принято: оно пустое или слишком длинное.', retryable: false, autoRetryMs: null, newDialog: false };
  if (error.code === 'NOT_FOUND') return { message: 'Диалог не найден — возможно, удалён на другом устройстве.', retryable: false, autoRetryMs: null, newDialog: true };
  if (error.status >= 500) return { message: 'Сервер VeltriX временно не отвечает.', retryable: true, autoRetryMs: null, newDialog: false };
  return { message: 'Не удалось отправить сообщение.', retryable: true, autoRetryMs: null, newDialog: false };
}

/** Key for idempotent sending: 8–64 of [A-Za-z0-9_-] (backend/docs/API.md). */
export function newClientMessageId(now: number = Date.now(), random: () => number = Math.random): string {
  const part = () => Math.floor(random() * 0xffffffff).toString(36).padStart(7, '0');
  return `vxm-${now.toString(36)}-${part()}${part()}`;
}

/** "Сегодня", "Вчера" or a date: groups for the dialogs list. */
export function dayGroup(at: number, now: number = Date.now()): string {
  const day = (t: number) => {
    const d = new Date(t);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  };
  const diff = Math.round((day(now) - day(at)) / 86_400_000);
  if (diff <= 0) return 'Сегодня';
  if (diff === 1) return 'Вчера';
  const d = new Date(at);
  const months = ['янв.', 'февр.', 'марта', 'апр.', 'мая', 'июня', 'июля', 'авг.', 'сент.', 'окт.', 'нояб.', 'дек.'];
  return `${d.getDate()} ${months[d.getMonth()] ?? ''}${d.getFullYear() !== new Date(now).getFullYear() ? ` ${d.getFullYear()}` : ''}`;
}

/** Ticket draft from an AI Support exchange: the user's own question first, then what the AI suggested. */
export function ticketDraftFromChat(question: string, answer: string, conversationId: string | null, articleTitle: string | null): { subject: string; message: string } {
  const subject = (articleTitle ?? question.replace(/\s+/g, ' ')).slice(0, 80).trim() || 'Вопрос из AI Support';
  const parts = [`Мой вопрос: ${question.trim()}`, '', `Что предложил AI Support: ${answer.trim().slice(0, 700)}${answer.trim().length > 700 ? '…' : ''}`];
  if (conversationId !== null) parts.push('', `Диалог AI Support: ${conversationId}`);
  return { subject: subject.length >= 3 ? subject : 'Вопрос из AI Support', message: parts.join('\n').slice(0, 4_000) };
}
