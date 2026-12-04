import AsyncStorage from '@react-native-async-storage/async-storage';
import { useCallback, useEffect, useReducer, useRef, useState } from 'react';

import { ApiError } from '../api/client';
import type { AiLanguage } from '../api/client';
import type { AiConversation, AiProduct } from '../api/contracts';
import { api } from '../api/runtime';
import { getMarketFocus } from './marketFocus';
import { chatReducer, describeSendFailure, emptyChat, newClientMessageId } from './chatState';
import type { ChatState, SendFailure } from './chatState';

/** Only the id of the last open dialog is kept on the device; the dialogs themselves live on the server. */
const lastDialogKey = (product: AiProduct) => `veltrix.ai.lastConversation.${product}`;
/** USER_BUSY / USER_RATE / SERVER_BUSY are retried automatically, with the same message id. */
const MAX_AUTO_RETRIES = 15;

async function remember(product: AiProduct, id: string | null): Promise<void> {
  try {
    if (id === null) await AsyncStorage.removeItem(lastDialogKey(product));
    else await AsyncStorage.setItem(lastDialogKey(product), id);
  } catch {
    // Not critical: without it the newest dialog opens.
  }
}

async function recall(product: AiProduct): Promise<string | null> {
  try {
    return await AsyncStorage.getItem(lastDialogKey(product));
  } catch {
    return null;
  }
}

const LANGUAGE_KEY = 'veltrix.ai.language.v1';

export interface Chat {
  readonly state: ChatState;
  readonly conversations: readonly AiConversation[];
  /** First load (dialog list and the last dialog). */
  readonly loading: boolean;
  readonly loadError: ApiError | null;
  /** Opening another dialog. */
  readonly switching: boolean;
  /** Answers from the AI today (help-center fallbacks do not count). */
  readonly usedToday: number;
  /** Last failure that was not about one message (opening or deleting a dialog). */
  readonly notice: string | null;
  /** Reply language (shared by Assistant and Support, remembered on the device). */
  readonly language: AiLanguage;
  setLanguage(language: AiLanguage): void;
  send(text: string): void;
  retry(localId: string): void;
  discard(localId: string): void;
  open(id: string): void;
  startNew(): void;
  remove(id: string): Promise<boolean>;
  removeAll(): Promise<boolean>;
  reload(): void;
}

/**
 * One AI product's conversations. Dialogs are stored on the server, so they survive an app restart
 * or a new device; the app remembers which one was open. A question is sent with a clientMessageId:
 * retrying it (by hand or automatically) never asks the AI twice.
 */
export function useChat(product: AiProduct, initialUsed: number): Chat {
  const [state, dispatch] = useReducer(chatReducer, emptyChat);
  const [conversations, setConversations] = useState<AiConversation[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<ApiError | null>(null);
  const [switching, setSwitching] = useState(false);
  const [usedToday, setUsedToday] = useState(initialUsed);
  const [language, setLanguageState] = useState<AiLanguage>('auto');
  const languageRef = useRef<AiLanguage>('auto');
  useEffect(() => {
    AsyncStorage.getItem(LANGUAGE_KEY)
      .then((saved) => {
        if (saved === 'ru' || saved === 'en' || saved === 'auto') {
          languageRef.current = saved;
          setLanguageState(saved);
        }
      })
      .catch(() => undefined);
  }, []);
  const setLanguage = useCallback((next: AiLanguage) => {
    languageRef.current = next;
    setLanguageState(next);
    void AsyncStorage.setItem(LANGUAGE_KEY, next).catch(() => undefined);
  }, []);
  const [notice, setNotice] = useState<string | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;
  const mounted = useRef(true);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());

  useEffect(() => {
    mounted.current = true;
    const pending = timers.current;
    return () => {
      mounted.current = false;
      for (const timer of pending) clearTimeout(timer);
      pending.clear();
    };
  }, []);

  const refreshList = useCallback(async () => {
    try {
      const list = await api.conversations(product);
      if (mounted.current) setConversations(list);
    } catch {
      // The list refreshes again after the next message.
    }
  }, [product]);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const list = await api.conversations(product);
      const saved = await recall(product);
      const target = list.find((c) => c.id === saved) ?? list[0] ?? null;
      const detail = target !== null ? await api.conversation(target.id) : null;
      if (!mounted.current) return;
      setConversations(list);
      dispatch({ type: 'open', conversationId: detail?.id ?? null, messages: detail?.messages ?? [] });
    } catch (error) {
      if (mounted.current) setLoadError(error instanceof ApiError ? error : new ApiError('BAD_RESPONSE', 'load failed', 0));
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, [product]);

  useEffect(() => {
    void load();
  }, [load]);

  const attempt = useCallback(
    async (localId: string, text: string, tries: number) => {
      let conversationId = stateRef.current.conversationId;
      try {
        if (conversationId === null) {
          const created = await api.createConversation(product);
          conversationId = created.id;
          if (!mounted.current) return;
          dispatch({ type: 'created', conversationId });
          setConversations((list) => [created, ...list.filter((c) => c.id !== created.id)]);
          void remember(product, conversationId);
        }
        const reply = await api.sendMessage(conversationId, text, localId, languageRef.current, product === 'assistant' ? getMarketFocus() : {});
        // The user may have switched to another dialog meanwhile: the answer is stored, nothing to show here.
        if (!mounted.current || stateRef.current.conversationId !== conversationId) return;
        dispatch({ type: 'sent', localId, reply });
        if (reply.reply.source === 'ai' && !reply.replayed) setUsedToday((n) => n + 1);
        void refreshList();
      } catch (error) {
        if (!mounted.current) return;
        const failure: SendFailure = describeSendFailure(error);
        if (failure.autoRetryMs !== null && tries < MAX_AUTO_RETRIES) {
          const timer = setTimeout(() => {
            timers.current.delete(timer);
            void attempt(localId, text, tries + 1);
          }, failure.autoRetryMs);
          timers.current.add(timer);
          return;
        }
        dispatch({ type: 'failed', localId, error: failure });
      }
    },
    [product, refreshList],
  );

  const send = useCallback(
    (raw: string) => {
      const text = raw.trim();
      if (text === '' || stateRef.current.pending.some((p) => p.status === 'sending')) return;
      const localId = newClientMessageId();
      dispatch({ type: 'send', localId, text, now: Date.now() });
      void attempt(localId, text, 0);
    },
    [attempt],
  );

  const retry = useCallback(
    (localId: string) => {
      const pending = stateRef.current.pending.find((p) => p.localId === localId);
      if (pending === undefined || pending.status !== 'failed') return;
      dispatch({ type: 'retry', localId, now: Date.now() });
      void attempt(localId, pending.text, 0);
    },
    [attempt],
  );

  const discard = useCallback((localId: string) => dispatch({ type: 'discard', localId }), []);

  const open = useCallback(
    (id: string) => {
      if (id === stateRef.current.conversationId) return;
      setSwitching(true);
      setNotice(null);
      api
        .conversation(id)
        .then((detail) => {
          if (!mounted.current) return;
          dispatch({ type: 'open', conversationId: detail.id, messages: detail.messages });
          void remember(product, detail.id);
        })
        .catch(() => {
          if (!mounted.current) return;
          setNotice('Не удалось открыть диалог. Проверьте связь и попробуйте ещё раз.');
          void refreshList();
        })
        .finally(() => {
          if (mounted.current) setSwitching(false);
        });
    },
    [product, refreshList],
  );

  const startNew = useCallback(() => {
    dispatch({ type: 'open', conversationId: null, messages: [] });
    setNotice(null);
    void remember(product, null);
  }, [product]);

  const remove = useCallback(
    async (id: string) => {
      try {
        await api.deleteConversation(id);
      } catch (error) {
        if (!(error instanceof ApiError && error.code === 'NOT_FOUND')) {
          if (mounted.current) setNotice('Не удалось удалить диалог. Проверьте связь.');
          return false;
        }
      }
      if (!mounted.current) return true;
      setConversations((list) => list.filter((c) => c.id !== id));
      if (stateRef.current.conversationId === id) startNew();
      return true;
    },
    [startNew],
  );

  const removeAll = useCallback(async () => {
    try {
      await api.deleteAllConversations(product);
    } catch {
      if (mounted.current) setNotice('Не удалось удалить историю. Проверьте связь.');
      return false;
    }
    if (mounted.current) {
      setConversations([]);
      startNew();
    }
    return true;
  }, [product, startNew]);

  const reload = useCallback(() => void load(), [load]);

  return { state, conversations, loading, loadError, switching, usedToday, notice, language, setLanguage, send, retry, discard, open, startNew, remove, removeAll, reload };
}
