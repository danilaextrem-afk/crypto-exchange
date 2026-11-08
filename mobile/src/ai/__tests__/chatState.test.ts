import { ApiError } from '../../api/client';
import type { AiMessageView, AiReply } from '../../api/contracts';
import { chatItems, chatReducer, dayGroup, describeSendFailure, emptyChat, isSending, newClientMessageId, ticketDraftFromChat } from '../chatState';

const message = (id: string, role: 'user' | 'assistant', content: string, extra: Partial<AiMessageView> = {}): AiMessageView => ({
  id,
  role,
  content,
  source: 'ai',
  escalate: false,
  articles: [],
  createdAt: 1_000,
  ...extra,
});

const reply = (q: string, a: string, extra: Partial<AiReply> = {}): AiReply => ({
  userMessage: message(`u-${q}`, 'user', q),
  reply: message(`a-${q}`, 'assistant', a),
  redacted: false,
  usage: { inputTokens: 10, outputTokens: 5 },
  fallbackReason: null,
  replayed: false,
  ...extra,
});

describe('chat state', () => {
  it('shows a sent question at once, then replaces it with the stored exchange', () => {
    let state = chatReducer(emptyChat, { type: 'open', conversationId: 'aic_1', messages: [] });
    state = chatReducer(state, { type: 'send', localId: 'vxm-1', text: 'Что такое спред?', now: 5 });
    expect(isSending(state)).toBe(true);
    expect(chatItems(state).map((i) => i.kind)).toEqual(['typing', 'pending']);
    state = chatReducer(state, { type: 'sent', localId: 'vxm-1', reply: reply('Что такое спред?', 'Разница цен.') });
    expect(isSending(state)).toBe(false);
    expect(state.pending).toEqual([]);
    expect(state.messages.map((m) => m.content)).toEqual(['Что такое спред?', 'Разница цен.']);
  });

  it('lists newest first for an inverted list, and an answer knows its question', () => {
    const state = chatReducer(emptyChat, { type: 'open', conversationId: 'aic_1', messages: [message('1', 'user', 'В1'), message('2', 'assistant', 'О1'), message('3', 'user', 'В2'), message('4', 'assistant', 'О2')] });
    const items = chatItems(state);
    expect(items.map((i) => i.key)).toEqual(['4', '3', '2', '1']);
    const first = items[0];
    expect(first?.kind === 'message' ? first.question : 'none').toBe('В2');
  });

  it('a failed message stays with its reason; retry keeps the same id; discard removes it', () => {
    let state = chatReducer(emptyChat, { type: 'send', localId: 'vxm-2', text: 'Вопрос', now: 1 });
    const failure = describeSendFailure(new ApiError('NETWORK', 'offline', 0));
    state = chatReducer(state, { type: 'failed', localId: 'vxm-2', error: failure });
    expect(isSending(state)).toBe(false);
    expect(state.pending[0]?.status).toBe('failed');
    expect(state.pending[0]?.error?.retryable).toBe(true);
    expect(chatItems(state).map((i) => i.kind)).toEqual(['pending']);
    state = chatReducer(state, { type: 'retry', localId: 'vxm-2', now: 9 });
    expect(state.pending[0]).toEqual({ localId: 'vxm-2', text: 'Вопрос', status: 'sending', error: null, startedAt: 9 });
    state = chatReducer(state, { type: 'failed', localId: 'vxm-2', error: failure });
    state = chatReducer(state, { type: 'discard', localId: 'vxm-2' });
    expect(state.pending).toEqual([]);
  });

  it('a replayed answer that is already on screen is not added twice', () => {
    const exchange = reply('Вопрос', 'Ответ');
    let state = chatReducer(emptyChat, { type: 'open', conversationId: 'aic_1', messages: [exchange.userMessage, exchange.reply] });
    state = chatReducer(state, { type: 'send', localId: 'vxm-3', text: 'Вопрос', now: 1 });
    state = chatReducer(state, { type: 'sent', localId: 'vxm-3', reply: { ...exchange, replayed: true } });
    expect(state.messages.length).toBe(2);
    expect(state.pending.length).toBe(0);
  });

  it('opening another dialog drops local messages of the previous one', () => {
    let state = chatReducer(emptyChat, { type: 'send', localId: 'vxm-4', text: 'Вопрос', now: 1 });
    state = chatReducer(state, { type: 'open', conversationId: 'aic_2', messages: [] });
    expect(state).toEqual({ conversationId: 'aic_2', messages: [], pending: [] });
  });
});

describe('send failures', () => {
  it('maps server answers to plain messages and the right next step', () => {
    const busy = describeSendFailure(new ApiError('AI_LIMIT_REACHED', 'busy', 429, { limit: 'USER_BUSY', retryAfterMs: 2_000 }));
    expect(busy.autoRetryMs).toBe(3_000);
    const rate = describeSendFailure(new ApiError('AI_LIMIT_REACHED', 'rate', 429, { limit: 'USER_RATE', retryAfterMs: 7_200 }));
    expect(rate.message).toContain('8 с');
    expect(rate.autoRetryMs).toBe(8_000);
    const daily = describeSendFailure(new ApiError('AI_LIMIT_REACHED', 'daily', 429, { limit: 'USER_DAILY', retryAfterMs: 3_600_000 }), new Date(2026, 10, 5, 21, 30).getTime());
    expect(daily.retryable).toBe(false);
    expect(daily.message).toContain('22:30');
    const full = describeSendFailure(new ApiError('LIMIT_REACHED', 'full', 409, { limit: 'CONVERSATION_FULL' }));
    expect(full.newDialog).toBe(true);
    expect(describeSendFailure(new ApiError('AI_UNAVAILABLE', 'off', 503, { reason: 'NOT_CONFIGURED' })).retryable).toBe(false);
    expect(describeSendFailure(new ApiError('INTERNAL_ERROR', 'boom', 500)).retryable).toBe(true);
    expect(describeSendFailure(new ApiError('TIMEOUT', 'slow', 0)).message).toContain('Нет связи');
    expect(describeSendFailure(new Error('x')).retryable).toBe(true);
  });

  it('never shows technical text from the error', () => {
    const failure = describeSendFailure(new ApiError('INTERNAL_ERROR', 'TypeError at db.ts:42 secret', 500));
    expect(failure.message.includes('db.ts')).toBe(false);
  });
});

describe('helpers', () => {
  it('message ids match the server rule', () => {
    const id = newClientMessageId(1_700_000_000_000, () => 0.5);
    expect(/^[A-Za-z0-9_-]{8,64}$/.test(id)).toBe(true);
    expect(newClientMessageId() === newClientMessageId()).toBe(false);
  });

  it('groups dialogs by day', () => {
    const now = new Date(2026, 10, 5, 12, 0).getTime();
    expect(dayGroup(new Date(2026, 10, 5, 1, 0).getTime(), now)).toBe('Сегодня');
    expect(dayGroup(new Date(2026, 10, 4, 23, 0).getTime(), now)).toBe('Вчера');
    expect(dayGroup(new Date(2026, 9, 28, 9, 0).getTime(), now)).toBe('28 окт.');
    expect(dayGroup(new Date(2025, 0, 2, 9, 0).getTime(), now)).toBe('2 янв. 2025');
  });

  it('a ticket draft starts with the user question and carries the dialog reference', () => {
    const draft = ticketDraftFromChat('Не могу войти', 'Проверьте раскладку.', 'aic_9', 'Не получается войти');
    expect(draft.subject).toBe('Не получается войти');
    expect(draft.message.startsWith('Мой вопрос: Не могу войти')).toBe(true);
    expect(draft.message).toContain('Диалог AI Support: aic_9');
    const long = ticketDraftFromChat('x'.repeat(5_000), 'y'.repeat(5_000), null, null);
    expect(long.message.length <= 4_000).toBe(true);
    expect(long.subject.length <= 80).toBe(true);
  });
});
