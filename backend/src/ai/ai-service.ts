import type { AssistantRequestContext } from './assistant-context.ts';
import { randomUUID } from 'node:crypto';
import type { Clock } from '../common/clock.ts';
import { AppError, ErrorCodes } from '../common/errors.ts';
import type { Logger } from '../common/logger.ts';
import { RateLimiter } from '../common/rate-limiter.ts';
import type { AiConfig } from '../config/config.ts';
import type { AiArticleRef, AiConversation, AiConversationDetail, AiFallbackReason, AiFeedback, AiLimitKind, AiMessageSource, AiMessageView, AiProduct, AiReply, AiStatus, HelpArticle } from '../contracts/api-types.ts';
import type { Database } from '../db/database.ts';
import { asksForHuman, checkOutput, cleanUserInput } from './guard.ts';
import type { OutputIssue } from './guard.ts';
import { getArticle, searchArticles } from './help-center.ts';
import { ASSISTANT_SYSTEM_PROMPT, INSTRUCTION_LINES, languageInstruction, PROMPT_CANARY, SUPPORT_SYSTEM_PROMPT, withReference } from './prompts.ts';
import type { AiLanguage } from './prompts.ts';
import { AiProviderError } from './provider.ts';
import type { AiErrorKind, AiMessage, AiProvider } from './provider.ts';

const MAX_CONVERSATIONS_PER_PRODUCT = 50;
/** 100 question/answer pairs: bounds storage and the history view; a longer chat starts a new dialog. */
export const MAX_MESSAGES_PER_CONVERSATION = 200;
/** Consecutive transient failures that pause calls to the provider, and for how long. */
const FAILURES_BEFORE_PAUSE = 3;
const TRANSIENT_PAUSE_MS = 60_000;
/** A rejected key or model will not fix itself: pause longer, then try again. */
const CONFIG_PAUSE_MS = 5 * 60_000;

export interface AiServiceOptions {
  readonly db: Database;
  readonly config: AiConfig;
  readonly provider: AiProvider | null;
  readonly clock: Clock;
  readonly logger: Logger;
  /** Refreshes public market data used by assistantContext (bounded wait; failures are ignored). */
  readonly prepareContext?: (context: AssistantRequestContext, question: string) => Promise<void>;
  /** Anonymous, numbers-only context for AI Assistant (no e-mail, name or ids). */
  /** Reference data for one Assistant question: only what the question needs (assistant-context.ts). */
  readonly assistantContext: (userId: string, question: string, context: AssistantRequestContext) => string;
  readonly idFactory?: () => string;
  /** E-mail verification gate: false = this account may not use AI yet. Default: everyone may. */
  readonly canUseAi?: (userId: string) => boolean;
  /** Called when an unverified account tried to use AI (audit trail). */
  readonly onBlocked?: (userId: string) => void;
}

/** Operator view of the provider (GET /v1/ops/ai). No user data, no secrets. */
export interface AiHealthSnapshot {
  readonly state: 'not_configured' | 'ok' | 'degraded' | 'paused';
  readonly pausedUntil: number | null;
  readonly consecutiveFailures: number;
  readonly lastSuccessAt: number | null;
  readonly lastFailureAt: number | null;
  readonly lastFailureKind: AiErrorKind | null;
}

export interface AiDayStats {
  readonly day: string;
  readonly providerCalls: number;
  readonly aiAnswers: number;
  readonly fallbacks: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly averageLatencyMs: number | null;
  readonly failures: Record<string, number>;
  /** null when AI_PRICE_* are not set. */
  readonly costUsd: number | null;
}

export interface AiOpsReport {
  readonly provider: string | null;
  readonly model: string | null;
  readonly health: AiHealthSnapshot;
  readonly inFlight: number;
  readonly limits: { readonly globalDailyTokens: number; readonly dailyCostLimitUsd: number | null; readonly maxConcurrent: number; readonly userDailyRequests: number; readonly userDailyTokens: number };
  readonly budgetToday: { readonly reservedTokens: number; readonly requests: number };
  readonly today: AiDayStats;
  readonly last7Days: readonly AiDayStats[];
  /** Ratings of answers (👍/👎) by when they were given; ai* = answers of the model, fallbackDown = help-center answers rated down. */
  readonly feedback: { readonly last24h: AiFeedbackStats; readonly last7Days: AiFeedbackStats };
}

export interface AiFeedbackStats {
  readonly up: number;
  readonly down: number;
  readonly aiUp: number;
  readonly aiDown: number;
  readonly fallbackDown: number;
}

export interface AiProbeResult {
  readonly ok: boolean;
  readonly ms: number;
  readonly model: string | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly requestId: string | null;
  readonly error: { readonly kind: AiErrorKind; readonly status: number | null; readonly providerType: string | null } | null;
  /** First characters of the reply, to see that a real model answered. */
  readonly sample: string | null;
}

interface ConversationRow {
  id: string;
  user_id: string;
  product: string;
  title: string;
  created_at: number;
  updated_at: number;
}

interface MessageRow {
  id: string;
  seq: number;
  role: string;
  content: string;
  source: string;
  escalate: number;
  articles: string;
  fallback_reason: string | null;
  feedback: number | null;
  created_at: number;
}

/** Pauses calls to a failing provider (circuit breaker); answers come from the fallback meanwhile. */
class ProviderHealth {
  private failures = 0;
  private readonly accounts = new Set<string>();
  private pausedUntil = 0;
  lastSuccessAt: number | null = null;
  lastFailureAt: number | null = null;
  lastFailureKind: AiErrorKind | null = null;
  consecutiveFailures = 0;

  noteSuccess(now: number): void {
    this.lastSuccessAt = now;
    this.consecutiveFailures = 0;
  }

  noteFailure(kind: AiErrorKind, now: number): void {
    this.lastFailureAt = now;
    this.lastFailureKind = kind;
    this.consecutiveFailures += 1;
  }

  pausedUntilAt(now: number): number | null {
    return now < this.pausedUntil ? this.pausedUntil : null;
  }

  paused(now: number): boolean {
    return now < this.pausedUntil;
  }

  /** For the status shown to people: paused, or the last provider call failed on the provider's side. */
  troubled(now: number): boolean {
    if (this.paused(now)) return true;
    if (this.consecutiveFailures === 0) return false;
    return this.lastFailureKind === 'timeout' || this.lastFailureKind === 'unavailable' || this.lastFailureKind === 'rate_limited' || this.lastFailureKind === 'auth';
  }

  /** Until when the provider's free daily quota is known to be used up (no calls until then). */
  quotaUntil = 0;

  success(): void {
    this.failures = 0;
    this.accounts.clear();
    this.pausedUntil = 0;
  }

  /**
   * Only provider-side trouble counts: timeouts, outages, throttling. A request the provider rejects
   * as malformed (400, 413, 422) and an unusable answer are about that one request, and a streak needs
   * failures from at least two accounts — so one user can not switch AI off for everybody. A rejected
   * key (401/403) or an unknown model (404) is configuration: pause longer.
   */
  failure(error: AiProviderError, userId: string, now: number): void {
    if (error.providerType === 'daily_quota') {
      // The free quota is gone: asking again only burns requests. Pause until the provider says, at most 1 h.
      const wait = Math.min(QUOTA_PAUSE_MAX_MS, Math.max(QUOTA_PAUSE_MIN_MS, error.retryAfterMs ?? QUOTA_PAUSE_MIN_MS));
      this.pausedUntil = now + wait;
      this.quotaUntil = now + wait;
      return;
    }
    if (error.kind === 'auth' || (error.kind === 'bad_request' && error.status === 404)) {
      this.pausedUntil = now + CONFIG_PAUSE_MS;
      return;
    }
    if (error.kind !== 'timeout' && error.kind !== 'unavailable' && error.kind !== 'rate_limited') return;
    this.failures += 1;
    this.accounts.add(userId);
    if (this.failures >= FAILURES_BEFORE_PAUSE && this.accounts.size >= 2) this.pausedUntil = now + TRANSIENT_PAUSE_MS;
  }
}

const QUOTA_PAUSE_MIN_MS = 5 * 60_000;
const QUOTA_PAUSE_MAX_MS = 60 * 60_000;

const REASON: Record<AiErrorKind, AiFallbackReason> = {
  timeout: 'TIMEOUT',
  rate_limited: 'RATE_LIMITED',
  auth: 'AUTH',
  bad_request: 'BAD_REQUEST',
  unavailable: 'UNAVAILABLE',
  invalid_response: 'INVALID_RESPONSE',
};

/** What the user is told; the technical reason goes to the server log only. */
const REASON_TEXT: Record<AiFallbackReason, string> = {
  TIMEOUT: 'сервис AI не ответил вовремя',
  RATE_LIMITED: 'сервис AI сейчас перегружен',
  AUTH: 'сервис AI временно недоступен',
  BAD_REQUEST: 'сервис AI временно недоступен',
  UNAVAILABLE: 'сервис AI временно недоступен',
  INVALID_RESPONSE: 'сервис AI вернул непригодный ответ',
  CIRCUIT_OPEN: 'сервис AI временно недоступен',
  QUOTA_EXHAUSTED: 'бесплатная квота AI-провайдера на сегодня закончилась (VeltriX работает на бесплатном тарифе и не переходит на платный). AI снова заработает после сброса квоты',
};

interface PreparedRequest {
  readonly system: string;
  readonly messages: AiMessage[];
  readonly question: string;
  readonly articles: readonly AiArticleRef[];
}

/** Conservative (about 2 characters per token, Cyrillic included): the reservation is settled with the real usage. */
function estimateTokens(request: PreparedRequest): number {
  const chars = request.system.length + request.messages.reduce((sum, m) => sum + m.content.length, 0);
  return Math.ceil(chars / 2);
}

interface Outcome {
  readonly text: string;
  readonly source: AiMessageSource;
  readonly escalate: boolean;
  readonly fallbackReason: AiFallbackReason | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly issues: readonly OutputIssue[];
  readonly articles: readonly AiArticleRef[];
}

/**
 * AI gateway shared by AI Assistant and AI Support (two products, one infrastructure):
 * conversations per user, daily and per-minute limits, concurrency caps, personal-data redaction
 * BEFORE anything leaves the server, prompt-injection isolation (prompts.ts), output checks
 * (guard.ts), and fallback answers from the help center when the provider fails. A failed provider
 * call never leaves half a conversation: the exchange is stored once, with its source.
 */
export class AiService {
  private readonly options: AiServiceOptions;
  private readonly newId: () => string;
  private readonly health = new ProviderHealth();
  private readonly perMinute: RateLimiter;
  private readonly busyUsers = new Set<string>();
  /** Dialogs with a question at the provider: never evicted to make room for a new dialog. */
  private readonly answering = new Set<string>();
  private inFlight = 0;
  private purgeTimer: unknown = null;
  private costWarnedDay: string | null = null;
  private lastProbeAt = -Infinity;

  constructor(options: AiServiceOptions) {
    this.options = options;
    this.newId = options.idFactory ?? (() => randomUUID());
    const perMinute = options.config.userRequestsPerMinute;
    this.perMinute = new RateLimiter({ capacity: perMinute, refillPerSec: perMinute / 60, maxKeys: 50_000, now: () => options.clock.now() });
  }

  status(userId: string | null): AiStatus {
    const { provider, config, clock } = this.options;
    const usage = userId === null ? null : this.usage(userId);
    const configured = provider !== null;
    const verified = userId === null || this.options.canUseAi === undefined || this.options.canUseAi(userId);
    const available = configured && verified;
    const reason = !configured ? 'NOT_CONFIGURED' : !verified ? 'EMAIL_NOT_VERIFIED' : null;
    return {
      assistant: { available, reason },
      support: { available, reason, helpCenter: true },
      provider: provider?.name ?? null,
      model: provider?.model ?? null,
      degraded: configured && this.health.troubled(clock.now()),
      quotaExhausted: configured && clock.now() < this.health.quotaUntil,
      limits: {
        maxInputChars: config.maxInputChars,
        dailyRequests: config.userDailyRequests,
        dailyTokens: config.userDailyTokens,
        usedRequests: usage?.requests ?? 0,
        usedTokens: usage?.tokens ?? 0,
        requestsPerMinute: config.userRequestsPerMinute,
      },
    };
  }

  listConversations(userId: string, product: AiProduct): AiConversation[] {
    return this.options.db
      .all<ConversationRow>('SELECT * FROM ai_conversations WHERE user_id = ? AND product = ? ORDER BY updated_at DESC, seq DESC LIMIT 100', userId, product)
      .map((row) => this.toConversation(row));
  }

  createConversation(userId: string, product: AiProduct): AiConversation {
    const { db, clock } = this.options;
    const count = Number(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM ai_conversations WHERE user_id = ? AND product = ?', userId, product)?.n ?? 0);
    if (count >= MAX_CONVERSATIONS_PER_PRODUCT) {
      // Keep the store bounded: the oldest conversation goes (not one whose answer is on its way).
      const oldest = db.all<{ id: string }>('SELECT id FROM ai_conversations WHERE user_id = ? AND product = ? ORDER BY updated_at ASC LIMIT 5', userId, product);
      const victim = oldest.find((c) => !this.answering.has(c.id));
      if (victim === undefined) throw new AppError(ErrorCodes.AI_LIMIT_REACHED, 'Дождитесь ответов в других диалогах.', 429, { limit: 'USER_BUSY' satisfies AiLimitKind, retryAfterMs: 2_000 });
      db.run('DELETE FROM ai_conversations WHERE id = ?', victim.id);
    }
    const id = `aic_${this.newId()}`;
    const now = clock.now();
    db.run('INSERT INTO ai_conversations (id, user_id, product, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', id, userId, product, 'Новый диалог', now, now);
    return this.toConversation(this.requireConversation(userId, id));
  }

  getConversation(userId: string, id: string): AiConversationDetail {
    const row = this.requireConversation(userId, id);
    return { ...this.toConversation(row), messages: this.messages(id) };
  }

  deleteConversation(userId: string, id: string): void {
    this.requireConversation(userId, id);
    this.options.db.run('DELETE FROM ai_conversations WHERE id = ? AND user_id = ?', id, userId);
  }

  /** Deletes every conversation of one product (messages go with them). Returns how many. */
  deleteAllConversations(userId: string, product: AiProduct): number {
    return this.options.db.run('DELETE FROM ai_conversations WHERE user_id = ? AND product = ?', userId, product).changes;
  }

  /**
   * @param clientMessageId optional key from the app: sending the same key again (a retry after a
   *        lost connection) returns the stored exchange instead of asking the AI a second time.
   */
  async sendMessage(userId: string, conversationId: string, text: string, clientMessageId?: string, language: AiLanguage = 'auto', context: AssistantRequestContext = {}): Promise<AiReply> {
    const { provider, config, clock } = this.options;
    const conversation = this.requireConversation(userId, conversationId);
    const product = conversation.product as AiProduct;
    if (provider === null) {
      throw new AppError(ErrorCodes.AI_UNAVAILABLE, 'AI не подключён на сервере', 503, { reason: 'NOT_CONFIGURED' });
    }
    if (this.options.canUseAi !== undefined && !this.options.canUseAi(userId)) {
      this.options.onBlocked?.(userId);
      throw new AppError(ErrorCodes.EMAIL_NOT_VERIFIED, 'Подтвердите почту, чтобы пользоваться AI: код отправлен на ваш адрес.', 403, { reason: 'EMAIL_NOT_VERIFIED' });
    }
    const typed = text.trim();
    if ([...typed].length > config.maxInputChars) {
      throw new AppError(ErrorCodes.INVALID_REQUEST, `Сообщение длиннее ${config.maxInputChars} символов`, 400, { maxInputChars: config.maxInputChars });
    }
    const input = cleanUserInput(typed);
    if (input.text === '') throw new AppError(ErrorCodes.INVALID_REQUEST, 'Сообщение пустое', 400);
    if (clientMessageId !== undefined) {
      const replay = this.replay(conversation.id, clientMessageId, input.text);
      if (replay !== null) return { ...replay, redacted: input.redacted };
    }
    const stored = Number(this.options.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM ai_messages WHERE conversation_id = ?', conversation.id)?.n ?? 0);
    if (stored + 2 > MAX_MESSAGES_PER_CONVERSATION) {
      throw new AppError(ErrorCodes.LIMIT_REACHED, 'Диалог слишком длинный. Начните новый диалог.', 409, { limit: 'CONVERSATION_FULL' satisfies AiLimitKind, maxMessages: MAX_MESSAGES_PER_CONVERSATION });
    }
    // The request is prepared first: its size is part of the budget check.
    const paused = this.health.paused(clock.now());
    if (!paused && product === 'assistant' && this.options.prepareContext !== undefined) {
      // At most 2 s: a slow exchange must not hold the answer; stale or missing data is said in the context.
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([this.options.prepareContext(context, input.text).catch(() => undefined), new Promise((resolve) => (timer = setTimeout(resolve, 2_000)))]);
      clearTimeout(timer);
    }
    const request = paused ? null : this.buildRequest(product, userId, conversation.id, input.text, language, context);
    const estimate = request === null ? 0 : estimateTokens(request) + config.maxOutputTokens;
    this.checkLimits(userId, estimate);
    const rate = this.perMinute.take(userId);
    if (!rate.allowed) {
      throw new AppError(ErrorCodes.AI_LIMIT_REACHED, 'Слишком много сообщений подряд. Подождите немного.', 429, { limit: 'USER_RATE' satisfies AiLimitKind, retryAfterMs: Math.max(1_000, Math.ceil(rate.retryAfterMs)) });
    }
    if (this.busyUsers.has(userId)) {
      throw new AppError(ErrorCodes.AI_LIMIT_REACHED, 'Дождитесь ответа на предыдущее сообщение.', 429, { limit: 'USER_BUSY' satisfies AiLimitKind, retryAfterMs: 2_000 });
    }
    if (this.inFlight >= config.maxConcurrent) {
      throw new AppError(ErrorCodes.AI_LIMIT_REACHED, 'AI сейчас занят другими вопросами. Повторите через несколько секунд.', 429, { limit: 'SERVER_BUSY' satisfies AiLimitKind, retryAfterMs: 3_000 });
    }
    // Reserved before the provider is called and settled afterwards in its own statements: parallel
    // requests can not overshoot a limit, and an answer that can not be stored (the dialog was deleted
    // meanwhile) is still paid for.
    if (request !== null) this.charge(userId, 1, estimate);
    this.busyUsers.add(userId);
    this.answering.add(conversation.id);
    this.inFlight += 1;
    try {
      const started = clock.now();
      const outcome = request === null ? this.fallback(product, input.text, clock.now() < this.health.quotaUntil ? 'QUOTA_EXHAUSTED' : 'CIRCUIT_OPEN') : await this.answer(provider, product, userId, request);
      if (request !== null) this.settle(userId, estimate, outcome);
      this.recordStats(outcome.source === 'ai' ? { aiAnswers: 1 } : { fallbacks: 1 });
      let reply: { userMessage: AiMessageView; reply: AiMessageView };
      try {
        reply = this.store(conversation, input.text, outcome, clientMessageId);
      } catch (error) {
        if (this.options.db.get('SELECT 1 AS present FROM ai_conversations WHERE id = ?', conversation.id) === undefined) {
          throw new AppError(ErrorCodes.NOT_FOUND, 'Диалог удалён, пока AI готовил ответ', 404);
        }
        throw error;
      }
      this.options.logger.info('AI answer', {
        product,
        provider: provider.name,
        model: provider.model,
        source: outcome.source,
        fallbackReason: outcome.fallbackReason,
        escalate: outcome.escalate,
        ms: clock.now() - started,
        promptUnits: outcome.inputTokens,
        completionUnits: outcome.outputTokens,
        issues: outcome.issues,
        redacted: input.redacted,
        injectionSuspected: input.injectionSuspected,
      });
      return { ...reply, redacted: input.redacted, usage: { inputTokens: outcome.inputTokens, outputTokens: outcome.outputTokens }, fallbackReason: outcome.fallbackReason, replayed: false };
    } finally {
      this.busyUsers.delete(userId);
      this.answering.delete(conversation.id);
      this.inFlight -= 1;
    }
  }

  /** Deletes dialogs untouched for longer than AI_HISTORY_RETENTION_DAYS (0 = keep). Returns how many. */
  purgeExpired(): number {
    const days = this.options.config.historyRetentionDays;
    if (days <= 0) return 0;
    const cutoff = this.options.clock.now() - days * 86_400_000;
    return this.options.db.run('DELETE FROM ai_conversations WHERE updated_at < ?', cutoff).changes;
  }

  /** Purges expired history now and every 6 hours. */
  start(): void {
    if (this.purgeTimer !== null) return;
    const purge = () => {
      const deleted = this.purgeExpired();
      if (deleted > 0) this.options.logger.info('Expired AI conversations deleted', { deleted });
    };
    purge();
    this.purgeTimer = this.options.clock.setInterval(purge, 6 * 3_600_000);
  }

  stop(): void {
    if (this.purgeTimer !== null) this.options.clock.clearInterval(this.purgeTimer);
    this.purgeTimer = null;
  }

  private buildRequest(product: AiProduct, userId: string, conversationId: string, question: string, language: AiLanguage = 'auto', context: AssistantRequestContext = {}): PreparedRequest {
    const reference = this.reference(product, userId, question, context);
    const base = product === 'assistant' ? ASSISTANT_SYSTEM_PROMPT : SUPPORT_SYSTEM_PROMPT;
    const lang = languageInstruction(language);
    return {
      system: withReference(lang === '' ? base : `${base}\n${lang}`, reference.text),
      messages: [...this.history(conversationId), { role: 'user', content: question }],
      question,
      articles: reference.articles.map((article) => ({ id: article.id, title: article.title })),
    };
  }

  /**
   * Provider trouble is not the user's fault: the reserved request is given back. A request the
   * provider rejected and an unusable answer still count, so they can not be repeated for free.
   */
  private settle(userId: string, estimate: number, outcome: Outcome): void {
    const refund = outcome.source === 'fallback' && outcome.fallbackReason !== 'BAD_REQUEST' && outcome.fallbackReason !== 'INVALID_RESPONSE';
    this.charge(userId, refund ? -1 : 0, outcome.inputTokens + outcome.outputTokens - estimate);
  }

  private charge(userId: string, requests: number, tokens: number): void {
    const { db, clock } = this.options;
    const day = new Date(clock.now()).toISOString().slice(0, 10);
    db.run(
      'INSERT INTO ai_usage (user_id, day, requests, tokens) VALUES (?, ?, MAX(0, ?), MAX(0, ?)) ON CONFLICT(user_id, day) DO UPDATE SET requests = MAX(0, requests + ?), tokens = MAX(0, tokens + ?)',
      userId,
      day,
      requests,
      tokens,
      requests,
      tokens,
    );
    db.run('INSERT INTO ai_budget (day, requests, tokens) VALUES (?, MAX(0, ?), MAX(0, ?)) ON CONFLICT(day) DO UPDATE SET requests = MAX(0, requests + ?), tokens = MAX(0, tokens + ?)', day, requests, tokens, requests, tokens);
  }

  private async answer(provider: AiProvider, product: AiProduct, userId: string, request: PreparedRequest): Promise<Outcome> {
    const { config, clock, logger } = this.options;
    const { articles, question } = request;
    const started = clock.now();
    let answer;
    try {
      answer = await provider.complete({ system: request.system, messages: request.messages, maxTokens: config.maxOutputTokens, temperature: config.temperature, timeoutMs: config.timeoutMs });
    } catch (error) {
      const failure = error instanceof AiProviderError ? error : new AiProviderError('unavailable', 'AI provider call failed');
      this.health.failure(failure, userId, clock.now());
      this.health.noteFailure(failure.kind, clock.now());
      this.recordStats({ providerCalls: 1, latencyMs: clock.now() - started, failureKind: failure.kind });
      const details = { product, provider: provider.name, model: provider.model, kind: failure.kind, status: failure.status, providerType: failure.providerType, requestId: failure.requestId, reason: failure.message, ms: clock.now() - started };
      // A rejected key or model needs an operator; transient trouble is a warning.
      if (failure.kind === 'auth' || (failure.kind === 'bad_request' && failure.status === 404)) logger.error('AI provider rejected the request: check AI_API_KEY, AI_MODEL and AI_BASE_URL', details);
      else logger.warn('AI provider call failed', details);
      return this.fallback(product, question, failure.providerType === 'daily_quota' ? 'QUOTA_EXHAUSTED' : REASON[failure.kind]);
    }
    this.recordStats({ providerCalls: 1, latencyMs: clock.now() - started, inputTokens: answer.inputTokens, outputTokens: answer.outputTokens });
    this.health.noteSuccess(clock.now());
    if (answer.finish === 'refused') {
      this.health.success();
      return {
        text:
          product === 'assistant'
            ? 'На этот вопрос я ответить не могу. Могу рассказать, как устроены функции VeltriX, или объяснить понятия рынка.'
            : 'На этот вопрос я ответить не могу. Если он о работе приложения, сформулируйте иначе или создайте обращение во вкладке «Обращения».',
        source: 'ai',
        escalate: false,
        fallbackReason: null,
        inputTokens: answer.inputTokens,
        outputTokens: answer.outputTokens,
        issues: [],
        articles: [],
      };
    }
    const checked = checkOutput(answer.text, { product, canary: PROMPT_CANARY, instructionLines: INSTRUCTION_LINES, truncated: answer.finish === 'truncated' });
    if (checked.issues.includes('empty')) {
      // About this one answer (e.g. only the escalation marker), not the provider's health: no pause.
      logger.warn('AI provider answer was empty after checks', { product, provider: provider.name, requestId: answer.requestId });
      this.recordStats({ failureKind: 'invalid_response' });
      return { ...this.fallback(product, question, 'INVALID_RESPONSE'), inputTokens: answer.inputTokens, outputTokens: answer.outputTokens };
    }
    this.health.success();
    if (checked.issues.length > 0) logger.warn('AI answer replaced or trimmed by output checks', { product, issues: checked.issues, requestId: answer.requestId });
    return {
      text: checked.text,
      source: 'ai',
      escalate: product === 'support' && (checked.escalate || asksForHuman(question)),
      fallbackReason: null,
      inputTokens: answer.inputTokens,
      outputTokens: answer.outputTokens,
      issues: checked.issues,
      articles,
    };
  }

  /** Answer from the help center when the AI did not answer. Says so plainly. */
  private fallback(product: AiProduct, question: string, reason: AiFallbackReason): Outcome {
    const articles = searchArticles(question, 3)
      .map((summary) => getArticle(summary.id))
      .filter((article) => article !== undefined);
    const refs = articles.map((article) => ({ id: article.id, title: article.title }));
    const name = product === 'assistant' ? 'AI Assistant' : 'AI Support';
    const lines = [`${name} сейчас не ответил: ${REASON_TEXT[reason]}. Это ответ из справочного центра, не от AI.`];
    if (articles.length > 0) {
      lines.push('', 'Что есть в справке по вашему вопросу:');
      for (const article of articles) lines.push(`• «${article.title}». ${firstSentences(article.body, 220)}`);
    } else {
      lines.push('', 'Подходящих статей в справке не нашлось.');
    }
    lines.push(
      '',
      product === 'support'
        ? 'Если это не помогло, создайте обращение во вкладке «Обращения» — его прочитает сотрудник поддержки.'
        : 'Повторите вопрос через несколько минут.',
    );
    return { text: lines.join('\n'), source: 'fallback', escalate: product === 'support', fallbackReason: reason, inputTokens: 0, outputTokens: 0, issues: [], articles: refs };
  }

  private store(conversation: ConversationRow, question: string, outcome: Outcome, clientMessageId: string | undefined): { userMessage: AiMessageView; reply: AiMessageView } {
    const { db, clock } = this.options;
    const now = clock.now();
    // Both halves of an exchange carry its source, so fallback exchanges are left out of the AI's history.
    const userMessage: AiMessageView = { id: `aim_${this.newId()}`, role: 'user', content: question, source: outcome.source, escalate: false, articles: [], feedback: null, createdAt: now };
    const reply: AiMessageView = { id: `aim_${this.newId()}`, role: 'assistant', content: outcome.text, source: outcome.source, escalate: outcome.escalate, articles: [...outcome.articles], feedback: null, createdAt: now };
    db.transaction(() => {
      db.run(
        'INSERT INTO ai_messages (id, conversation_id, role, content, source, escalate, client_message_id, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)',
        userMessage.id,
        conversation.id,
        'user',
        userMessage.content,
        userMessage.source,
        clientMessageId ?? null,
        now,
      );
      db.run(
        'INSERT INTO ai_messages (id, conversation_id, role, content, source, escalate, fallback_reason, articles, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        reply.id,
        conversation.id,
        'assistant',
        reply.content,
        reply.source,
        reply.escalate ? 1 : 0,
        outcome.fallbackReason,
        JSON.stringify(reply.articles),
        now,
      );
      const title = conversation.title === 'Новый диалог' ? question.replace(/\s+/g, ' ').slice(0, 60) : conversation.title;
      db.run('UPDATE ai_conversations SET title = ?, updated_at = ? WHERE id = ?', title, now, conversation.id);
    });
    return { userMessage, reply };
  }

  /** Earlier exchanges the AI itself answered, oldest first, as whole question/answer pairs. */
  private history(conversationId: string): AiMessage[] {
    const keep = this.options.config.historyMessages;
    if (keep === 0) return [];
    const rows = this.options.db.all<{ role: string; content: string }>(
      "SELECT role, content FROM ai_messages WHERE conversation_id = ? AND source = 'ai' ORDER BY seq DESC LIMIT ?",
      conversationId,
      keep,
    );
    const ordered = rows.reverse().map((row): AiMessage => ({ role: row.role === 'assistant' ? 'assistant' : 'user', content: row.content }));
    while (ordered[0]?.role === 'assistant') ordered.shift();
    return ordered;
  }

  /** Reference data: numbers of the demo account (assistant) and help articles found for the question. */
  private reference(product: AiProduct, userId: string, question: string, context: AssistantRequestContext = {}): { text: string; articles: HelpArticle[] } {
    const articles = searchArticles(question, product === 'assistant' ? 2 : 3)
      .map((summary) => getArticle(summary.id))
      .filter((article) => article !== undefined);
    const quoted = articles.map((article) => `Статья справки «${article.title}»:\n${article.body}`);
    if (product === 'assistant') {
      return { text: [this.options.assistantContext(userId, question, context), quoted.length > 0 ? `\nСправка VeltriX по теме вопроса:\n${quoted.join('\n\n')}` : ''].join('\n'), articles };
    }
    return { text: quoted.length > 0 ? quoted.join('\n\n') : 'Подходящих статей справки не найдено.', articles };
  }

  /** The exchange stored for this clientMessageId, or null. Same key with another text is a conflict. */
  private replay(conversationId: string, clientMessageId: string, question: string): AiReply | null {
    const { db } = this.options;
    const asked = db.get<MessageRow>('SELECT * FROM ai_messages WHERE conversation_id = ? AND client_message_id = ?', conversationId, clientMessageId);
    if (asked === undefined) return null;
    if (asked.content !== question) {
      throw new AppError(ErrorCodes.IDEMPOTENCY_CONFLICT, 'Этот clientMessageId уже использован для другого сообщения', 409);
    }
    const answered = db.get<MessageRow>("SELECT * FROM ai_messages WHERE conversation_id = ? AND seq > ? AND role = 'assistant' ORDER BY seq ASC LIMIT 1", conversationId, asked.seq);
    if (answered === undefined) return null;
    const reason = answered.fallback_reason as AiFallbackReason | null;
    return { userMessage: toView(asked), reply: toView(answered), redacted: false, usage: { inputTokens: 0, outputTokens: 0 }, fallbackReason: reason, replayed: true };
  }

  private usage(userId: string): { requests: number; tokens: number } {
    const day = new Date(this.options.clock.now()).toISOString().slice(0, 10);
    const row = this.options.db.get<{ requests: number; tokens: number }>('SELECT requests, tokens FROM ai_usage WHERE user_id = ? AND day = ?', userId, day);
    return { requests: Number(row?.requests ?? 0), tokens: Number(row?.tokens ?? 0) };
  }

  private checkLimits(userId: string, estimate: number): void {
    const { config, db, clock } = this.options;
    const usage = this.usage(userId);
    if (usage.requests >= config.userDailyRequests || usage.tokens + estimate > config.userDailyTokens) {
      throw new AppError(ErrorCodes.AI_LIMIT_REACHED, 'Дневной лимит запросов к AI исчерпан. Он обновится завтра (UTC).', 429, {
        limit: 'USER_DAILY' satisfies AiLimitKind,
        retryAfterMs: msUntilUtcMidnight(clock.now()),
      });
    }
    const day = new Date(clock.now()).toISOString().slice(0, 10);
    const global = Number(db.get<{ tokens: number }>('SELECT tokens FROM ai_budget WHERE day = ?', day)?.tokens ?? 0);
    if (global + estimate > config.globalDailyTokens) {
      throw new AppError(ErrorCodes.AI_LIMIT_REACHED, 'AI временно недоступен: исчерпан общий дневной бюджет.', 429, {
        limit: 'GLOBAL_DAILY' satisfies AiLimitKind,
        retryAfterMs: msUntilUtcMidnight(clock.now()),
      });
    }
    const limit = config.dailyCostLimitUsd;
    if (limit !== null && estimate > 0) {
      const spent = this.dayStats(day).costUsd ?? 0;
      // The whole estimate priced at the dearer rate: a request can not push the spend over the cap.
      const worst = (estimate * Math.max(config.priceInputPerMTok ?? 0, config.priceOutputPerMTok ?? 0)) / 1_000_000;
      if (spent + worst > limit) {
        throw new AppError(ErrorCodes.AI_LIMIT_REACHED, 'AI временно недоступен: исчерпан общий дневной бюджет.', 429, {
          limit: 'GLOBAL_DAILY' satisfies AiLimitKind,
          retryAfterMs: msUntilUtcMidnight(clock.now()),
        });
      }
      if (spent >= limit * 0.8 && this.costWarnedDay !== day) {
        this.costWarnedDay = day;
        this.options.logger.warn('AI spend reached 80% of AI_DAILY_COST_LIMIT_USD', { spentUsd: round6(spent), limitUsd: limit });
      }
    }
  }

  // ---------------------------------------------------------------- feedback

  /**
   * The user's rating of one AI answer: a quality signal for the operator once a real model is
   * connected. Only the owner of the conversation, only assistant messages; `null` clears it.
   */
  rateMessage(userId: string, messageId: string, rating: AiFeedback | null): { messageId: string; feedback: AiFeedback | null } {
    const { db, clock } = this.options;
    const row = db.get<{ role: string }>(
      'SELECT m.role FROM ai_messages m JOIN ai_conversations c ON c.id = m.conversation_id WHERE m.id = ? AND c.user_id = ?',
      messageId,
      userId,
    );
    if (row === undefined) throw new AppError(ErrorCodes.NOT_FOUND, 'Message not found', 404);
    if (row.role !== 'assistant') throw new AppError(ErrorCodes.INVALID_REQUEST, 'Only AI answers can be rated', 400);
    db.run('UPDATE ai_messages SET feedback = ?, feedback_at = ? WHERE id = ?', rating === null ? null : rating === 'up' ? 1 : -1, rating === null ? null : clock.now(), messageId);
    return { messageId, feedback: rating };
  }

  private feedbackSince(sinceMs: number): { up: number; down: number; aiUp: number; aiDown: number; fallbackDown: number } {
    const rows = this.options.db.all<{ feedback: number; source: string; n: number }>(
      'SELECT feedback, source, COUNT(*) AS n FROM ai_messages WHERE feedback IS NOT NULL AND feedback_at >= ? GROUP BY feedback, source',
      sinceMs,
    );
    const out = { up: 0, down: 0, aiUp: 0, aiDown: 0, fallbackDown: 0 };
    for (const r of rows) {
      const n = Number(r.n);
      const up = Number(r.feedback) > 0;
      if (up) out.up += n;
      else out.down += n;
      if (r.source === 'ai') up ? (out.aiUp += n) : (out.aiDown += n);
      else if (!up) out.fallbackDown += n;
    }
    return out;
  }

  // ---------------------------------------------------------------- monitoring

  private recordStats(delta: { providerCalls?: number; aiAnswers?: number; fallbacks?: number; inputTokens?: number; outputTokens?: number; latencyMs?: number; failureKind?: AiErrorKind }): void {
    const { db, clock } = this.options;
    const day = new Date(clock.now()).toISOString().slice(0, 10);
    db.transaction(() => {
      const row = db.get<{ failures: string }>('SELECT failures FROM ai_daily_stats WHERE day = ?', day);
      let failures: Record<string, number> = {};
      try {
        failures = row === undefined ? {} : (JSON.parse(row.failures) as Record<string, number>);
      } catch {
        failures = {};
      }
      if (delta.failureKind !== undefined) failures[delta.failureKind] = (failures[delta.failureKind] ?? 0) + 1;
      db.run(
        'INSERT INTO ai_daily_stats (day, provider_calls, ai_answers, fallbacks, input_tokens, output_tokens, latency_ms_total, failures) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ' +
          'ON CONFLICT(day) DO UPDATE SET provider_calls = provider_calls + excluded.provider_calls, ai_answers = ai_answers + excluded.ai_answers, fallbacks = fallbacks + excluded.fallbacks, ' +
          'input_tokens = input_tokens + excluded.input_tokens, output_tokens = output_tokens + excluded.output_tokens, latency_ms_total = latency_ms_total + excluded.latency_ms_total, failures = excluded.failures',
        day,
        delta.providerCalls ?? 0,
        delta.aiAnswers ?? 0,
        delta.fallbacks ?? 0,
        delta.inputTokens ?? 0,
        delta.outputTokens ?? 0,
        Math.max(0, Math.round(delta.latencyMs ?? 0)),
        JSON.stringify(failures),
      );
    });
  }

  private dayStats(day: string): AiDayStats {
    const { config } = this.options;
    const row = this.options.db.get<{ provider_calls: number; ai_answers: number; fallbacks: number; input_tokens: number; output_tokens: number; latency_ms_total: number; failures: string }>(
      'SELECT * FROM ai_daily_stats WHERE day = ?',
      day,
    );
    let failures: Record<string, number> = {};
    try {
      failures = row === undefined ? {} : (JSON.parse(row.failures) as Record<string, number>);
    } catch {
      failures = {};
    }
    const input = Number(row?.input_tokens ?? 0);
    const output = Number(row?.output_tokens ?? 0);
    const calls = Number(row?.provider_calls ?? 0);
    const priced = config.priceInputPerMTok !== null && config.priceOutputPerMTok !== null;
    return {
      day,
      providerCalls: calls,
      aiAnswers: Number(row?.ai_answers ?? 0),
      fallbacks: Number(row?.fallbacks ?? 0),
      inputTokens: input,
      outputTokens: output,
      averageLatencyMs: calls > 0 ? Math.round(Number(row?.latency_ms_total ?? 0) / calls) : null,
      failures,
      costUsd: priced ? round6((input * (config.priceInputPerMTok ?? 0) + output * (config.priceOutputPerMTok ?? 0)) / 1_000_000) : null,
    };
  }

  healthSnapshot(): AiHealthSnapshot {
    const now = this.options.clock.now();
    const pausedUntil = this.health.pausedUntilAt(now);
    const state = this.options.provider === null ? 'not_configured' : pausedUntil !== null ? 'paused' : this.health.consecutiveFailures > 0 ? 'degraded' : 'ok';
    return {
      state,
      pausedUntil,
      consecutiveFailures: this.health.consecutiveFailures,
      lastSuccessAt: this.health.lastSuccessAt,
      lastFailureAt: this.health.lastFailureAt,
      lastFailureKind: this.health.lastFailureKind,
    };
  }

  opsReport(): AiOpsReport {
    const { provider, config, clock, db } = this.options;
    const now = clock.now();
    const today = new Date(now).toISOString().slice(0, 10);
    const budget = db.get<{ requests: number; tokens: number }>('SELECT requests, tokens FROM ai_budget WHERE day = ?', today);
    const days: AiDayStats[] = [];
    for (let i = 6; i >= 0; i -= 1) days.push(this.dayStats(new Date(now - i * 86_400_000).toISOString().slice(0, 10)));
    return {
      provider: provider?.name ?? null,
      model: provider?.model ?? null,
      health: this.healthSnapshot(),
      inFlight: this.inFlight,
      limits: {
        globalDailyTokens: config.globalDailyTokens,
        dailyCostLimitUsd: config.dailyCostLimitUsd,
        maxConcurrent: config.maxConcurrent,
        userDailyRequests: config.userDailyRequests,
        userDailyTokens: config.userDailyTokens,
      },
      budgetToday: { reservedTokens: Number(budget?.tokens ?? 0), requests: Number(budget?.requests ?? 0) },
      today: this.dayStats(today),
      last7Days: days,
      feedback: { last24h: this.feedbackSince(now - 86_400_000), last7Days: this.feedbackSince(now - 7 * 86_400_000) },
    };
  }

  /**
   * One tiny real request to the provider (operator check after setting the key). Counted in the
   * daily statistics and the server budget like any other call; not charged to any user.
   */
  async probe(): Promise<AiProbeResult> {
    const { provider, clock } = this.options;
    const started = clock.now();
    if (provider === null) {
      return { ok: false, ms: 0, model: null, inputTokens: 0, outputTokens: 0, requestId: null, error: { kind: 'bad_request', status: null, providerType: 'not_configured' }, sample: null };
    }
    const nextAllowed = this.lastProbeAt + 30_000;
    if (nextAllowed > started) throw new AppError(ErrorCodes.RATE_LIMITED, 'Проверка провайдера — не чаще раза в 30 секунд', 429, { retryAfterMs: nextAllowed - started });
    this.lastProbeAt = started;
    try {
      const answer = await provider.complete({
        system: 'You are a health check. Reply with the single word OK.',
        messages: [{ role: 'user', content: 'Health check: reply OK.' }],
        maxTokens: 16,
        temperature: 0,
        timeoutMs: Math.min(this.options.config.timeoutMs, 20_000),
      });
      const ms = clock.now() - started;
      this.recordStats({ providerCalls: 1, latencyMs: ms, inputTokens: answer.inputTokens, outputTokens: answer.outputTokens });
      this.chargeServer(answer.inputTokens + answer.outputTokens);
      this.health.noteSuccess(clock.now());
      this.health.success();
      return { ok: true, ms, model: provider.model, inputTokens: answer.inputTokens, outputTokens: answer.outputTokens, requestId: answer.requestId, error: null, sample: answer.text.slice(0, 40) };
    } catch (error) {
      const failure = error instanceof AiProviderError ? error : new AiProviderError('unavailable', 'AI provider call failed');
      const ms = clock.now() - started;
      this.recordStats({ providerCalls: 1, latencyMs: ms, failureKind: failure.kind });
      this.health.noteFailure(failure.kind, clock.now());
      return { ok: false, ms, model: provider.model, inputTokens: 0, outputTokens: 0, requestId: failure.requestId, error: { kind: failure.kind, status: failure.status, providerType: failure.providerType }, sample: null };
    }
  }

  private chargeServer(tokens: number): void {
    const day = new Date(this.options.clock.now()).toISOString().slice(0, 10);
    this.options.db.run('INSERT INTO ai_budget (day, requests, tokens) VALUES (?, 0, MAX(0, ?)) ON CONFLICT(day) DO UPDATE SET tokens = MAX(0, tokens + ?)', day, tokens, tokens);
  }

  /** The newest messages (the whole dialog while it is under the cap), oldest first. */
  private messages(conversationId: string): AiMessageView[] {
    return this.options.db
      .all<MessageRow>('SELECT * FROM (SELECT * FROM ai_messages WHERE conversation_id = ? ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC', conversationId, MAX_MESSAGES_PER_CONVERSATION)
      .map(toView);
  }

  private requireConversation(userId: string, id: string): ConversationRow {
    const row = this.options.db.get<ConversationRow>('SELECT * FROM ai_conversations WHERE id = ? AND user_id = ?', id, userId);
    if (row === undefined) throw new AppError(ErrorCodes.NOT_FOUND, 'Conversation not found', 404);
    return row;
  }

  private toConversation(row: ConversationRow): AiConversation {
    const count = Number(this.options.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM ai_messages WHERE conversation_id = ?', row.id)?.n ?? 0);
    return { id: row.id, product: row.product as AiProduct, title: row.title, messageCount: count, createdAt: Number(row.created_at), updatedAt: Number(row.updated_at) };
  }
}

function toView(row: MessageRow): AiMessageView {
  let articles: AiArticleRef[] = [];
  try {
    const parsed = JSON.parse(row.articles) as unknown;
    if (Array.isArray(parsed)) {
      articles = parsed
        .filter((item): item is AiArticleRef => typeof item === 'object' && item !== null && typeof (item as AiArticleRef).id === 'string' && typeof (item as AiArticleRef).title === 'string')
        .map((item) => ({ id: item.id, title: item.title }));
    }
  } catch {
    articles = [];
  }
  return {
    id: row.id,
    role: row.role === 'assistant' ? 'assistant' : 'user',
    content: row.content,
    source: row.source === 'fallback' ? 'fallback' : 'ai',
    escalate: Number(row.escalate) === 1,
    articles,
    feedback: row.role === 'assistant' && row.feedback !== null && row.feedback !== undefined ? (Number(row.feedback) > 0 ? 'up' : 'down') : null,
    createdAt: Number(row.created_at),
  };
}

function firstSentences(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const end = cut.lastIndexOf('. ');
  return end > 60 ? cut.slice(0, end + 1) : `${cut.trimEnd()}…`;
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function msUntilUtcMidnight(now: number): number {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1) - now;
}
