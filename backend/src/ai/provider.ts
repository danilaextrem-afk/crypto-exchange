import type { Clock } from '../common/clock.ts';
import { OutboundBlockedError, OutboundError } from '../common/outbound-http.ts';
import type { OutboundHttp, OutboundResponse } from '../common/outbound-http.ts';

/**
 * Provider-neutral AI interface. Everything above this file (limits, history, redaction, prompts,
 * output checks) is the same for every provider; adding one means implementing `AiProvider` and
 * registering it in `createAiProvider`. API keys come from the server environment only, travel only
 * in the request header to the provider, and are never logged or returned to clients.
 */
export interface AiMessage {
  readonly role: 'user' | 'assistant';
  readonly content: string;
}

export interface AiRequest {
  /** Instructions and reference data. Never contains user-typed text. */
  readonly system: string;
  /** Conversation turns, oldest first, ending with the new user message. */
  readonly messages: readonly AiMessage[];
  readonly maxTokens: number;
  readonly temperature: number;
  readonly timeoutMs: number;
}

export interface AiResponse {
  readonly text: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** Provider-neutral reason: complete, truncated (token limit) or refused (provider safety system). */
  readonly finish: 'complete' | 'truncated' | 'refused';
  /** The provider's own value, for logs. */
  readonly stopReason: string | null;
  /** Provider request id, for logs and provider support. Not shown to users. */
  readonly requestId: string | null;
  /** Calls made, retries included. */
  readonly attempts: number;
}

/**
 * timeout — no answer in time; rate_limited — provider throttled us; auth — key rejected, no
 * permission or billing problem; bad_request — provider rejected the request or the model id;
 * unavailable — provider down, overloaded or unreachable; invalid_response — unusable answer.
 */
export type AiErrorKind = 'timeout' | 'rate_limited' | 'auth' | 'bad_request' | 'unavailable' | 'invalid_response';

export class AiProviderError extends Error {
  readonly kind: AiErrorKind;
  /** HTTP status from the provider, when there was one. */
  readonly status: number | null;
  /** Provider error type such as `overloaded_error`, when given. Never contains user data. */
  readonly providerType: string | null;
  readonly retryAfterMs: number | null;
  readonly requestId: string | null;

  constructor(kind: AiErrorKind, message: string, details: { status?: number; providerType?: string | null; retryAfterMs?: number | null; requestId?: string | null } = {}) {
    super(message);
    this.name = 'AiProviderError';
    this.kind = kind;
    this.status = details.status ?? null;
    this.providerType = details.providerType ?? null;
    this.retryAfterMs = details.retryAfterMs ?? null;
    this.requestId = details.requestId ?? null;
  }
}

export interface AiProvider {
  readonly name: string;
  readonly model: string;
  complete(request: AiRequest): Promise<AiResponse>;
}

const tokens = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0);

/** Retry-After in seconds or as an HTTP date. */
function retryAfter(headers: Headers, now: number): number | null {
  const value = headers.get('retry-after');
  if (value === null) return null;
  if (/^\d+(\.\d+)?$/.test(value.trim())) return Math.ceil(Number(value) * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

function providerErrorType(text: string): string | null {
  try {
    const body = JSON.parse(text) as { error?: { type?: unknown; code?: unknown } };
    const type = body.error?.type ?? body.error?.code;
    return typeof type === 'string' && /^[a-z0-9_.-]{1,64}$/i.test(type) ? type : null;
  } catch {
    return null;
  }
}

/** HTTP status → error kind; the same table for every provider. */
function classifyStatus(status: number): AiErrorKind {
  if (status === 401 || status === 402 || status === 403) return 'auth';
  if (status === 429) return 'rate_limited';
  if (status === 408 || status === 504) return 'timeout';
  if (status >= 500) return 'unavailable';
  if (status === 400 || status === 404 || status === 413 || status === 422) return 'bad_request';
  return 'unavailable';
}

async function send(http: OutboundHttp, url: string, headers: Record<string, string>, body: unknown, timeoutMs: number): Promise<OutboundResponse> {
  try {
    return await http.request('POST', url, { timeoutMs, headers, body: JSON.stringify(body) });
  } catch (error) {
    if (error instanceof OutboundError && error.kind === 'timeout') throw new AiProviderError('timeout', 'AI provider did not answer in time');
    if (error instanceof OutboundBlockedError) throw new AiProviderError('bad_request', 'AI provider address is not allowed by the server configuration');
    if (error instanceof OutboundError && error.kind === 'too-large') throw new AiProviderError('invalid_response', 'AI provider answer is too large');
    throw new AiProviderError('unavailable', 'AI provider is not reachable');
  }
}

/**
 * A 429 that is about the DAILY free quota (Groq: «tokens per day (TPD)» / «requests per day (RPD)»;
 * OpenAI-style: insufficient_quota) — not a short overload. Marked so the user is told plainly.
 */
export function isDailyQuota(status: number, text: string): boolean {
  return status === 429 && /per day|\(TPD\)|\(RPD\)|insufficient_quota/i.test(text);
}

/** Which provider limit a 429 hit (Groq names it in brackets: TPM, RPM, TPD, RPD). Safe to log: no user data. */
export function limitScope(text: string): string | null {
  const m = /\((TPM|RPM|TPD|RPD|ASH|ASD)\)/.exec(text);
  return m?.[1] ?? (/insufficient_quota/i.test(text) ? 'insufficient_quota' : null);
}

function failure(response: OutboundResponse, requestIdHeader: string, now: number): AiProviderError {
  const kind = classifyStatus(response.status);
  const scope = response.status === 429 ? limitScope(response.text) : null;
  return new AiProviderError(kind, `AI provider error (HTTP ${response.status}${scope !== null ? `, limit ${scope}` : ''})`, {
    status: response.status,
    providerType: isDailyQuota(response.status, response.text) ? 'daily_quota' : providerErrorType(response.text),
    retryAfterMs: retryAfter(response.headers, now),
    requestId: response.headers.get(requestIdHeader),
  });
}

/** Claude: Anthropic Messages API, POST {base}/v1/messages. */
export class AnthropicProvider implements AiProvider {
  readonly name = 'anthropic';
  readonly model: string;
  private readonly http: OutboundHttp;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly now: () => number;

  constructor(options: { http: OutboundHttp; baseUrl: string; apiKey: string; model: string; now?: () => number }) {
    this.http = options.http;
    this.baseUrl = options.baseUrl;
    this.apiKey = options.apiKey;
    this.model = options.model;
    this.now = options.now ?? Date.now;
  }

  async complete(request: AiRequest): Promise<AiResponse> {
    const response = await send(
      this.http,
      `${this.baseUrl}/v1/messages`,
      { 'content-type': 'application/json', 'x-api-key': this.apiKey, 'anthropic-version': '2023-06-01' },
      { model: this.model, max_tokens: request.maxTokens, temperature: request.temperature, system: request.system, messages: request.messages },
      request.timeoutMs,
    );
    if (response.status !== 200) throw failure(response, 'request-id', this.now());
    const requestId = response.headers.get('request-id');
    let body: { type?: unknown; content?: unknown; usage?: { input_tokens?: unknown; output_tokens?: unknown }; stop_reason?: unknown };
    try {
      body = JSON.parse(response.text) as typeof body;
    } catch {
      throw new AiProviderError('invalid_response', 'AI provider returned invalid JSON', { requestId });
    }
    const stopReason = typeof body.stop_reason === 'string' ? body.stop_reason : null;
    const parts = Array.isArray(body.content) ? (body.content as Array<{ type?: unknown; text?: unknown }>) : [];
    const text = parts
      .filter((part) => part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text as string)
      .join('\n')
      .trim();
    const finish = stopReason === 'refusal' ? 'refused' : stopReason === 'max_tokens' || stopReason === 'model_context_window_exceeded' ? 'truncated' : 'complete';
    if (text === '' && finish !== 'refused') throw new AiProviderError('invalid_response', 'AI provider returned no text', { requestId });
    return { text, inputTokens: tokens(body.usage?.input_tokens), outputTokens: tokens(body.usage?.output_tokens), finish, stopReason, requestId, attempts: 1 };
  }
}

/**
 * Any OpenAI-style Chat Completions API, POST {base}/chat/completions: hosted services and local
 * model servers (for example Ollama or vLLM at http://127.0.0.1:…/v1, which need no key).
 */
export class OpenAiCompatibleProvider implements AiProvider {
  readonly name = 'openai_compatible';
  readonly model: string;
  private readonly http: OutboundHttp;
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly now: () => number;
  private readonly reasoningEffort: string | undefined;

  constructor(options: { http: OutboundHttp; baseUrl: string; apiKey: string | undefined; model: string; now?: () => number; reasoningEffort?: string }) {
    this.http = options.http;
    this.baseUrl = options.baseUrl;
    this.apiKey = options.apiKey;
    this.model = options.model;
    this.now = options.now ?? Date.now;
    // Only sent when configured: providers without reasoning models may reject the field.
    this.reasoningEffort = options.reasoningEffort === undefined || options.reasoningEffort === 'default' ? undefined : options.reasoningEffort;
  }

  async complete(request: AiRequest): Promise<AiResponse> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.apiKey !== undefined) headers.authorization = `Bearer ${this.apiKey}`;
    const response = await send(
      this.http,
      `${this.baseUrl}/chat/completions`,
      headers,
      {
        model: this.model,
        max_tokens: request.maxTokens,
        temperature: request.temperature,
        ...(this.reasoningEffort === undefined ? {} : { reasoning_effort: this.reasoningEffort }),
        messages: [{ role: 'system', content: request.system }, ...request.messages],
      },
      request.timeoutMs,
    );
    if (response.status !== 200) throw failure(response, 'x-request-id', this.now());
    const requestId = response.headers.get('x-request-id');
    let body: { choices?: unknown; usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } };
    try {
      body = JSON.parse(response.text) as typeof body;
    } catch {
      const type = response.headers.get('content-type') ?? 'unknown';
      throw new AiProviderError('invalid_response', `AI provider returned invalid JSON (content-type ${type}, ${response.text.length} bytes)`, { requestId });
    }
    const choice = Array.isArray(body.choices) ? (body.choices[0] as { message?: { content?: unknown; refusal?: unknown }; finish_reason?: unknown } | undefined) : undefined;
    const stopReason = typeof choice?.finish_reason === 'string' ? choice.finish_reason : null;
    const content = choice?.message?.content;
    const text = typeof content === 'string' ? content.trim() : '';
    const refused = stopReason === 'content_filter' || (typeof choice?.message?.refusal === 'string' && choice.message.refusal !== '');
    const finish = refused ? 'refused' : stopReason === 'length' ? 'truncated' : 'complete';
    if (text === '' && finish !== 'refused') {
      // Say WHY for the operator: an error object in a 200 body, or the shape that came back.
      // Only structure and the provider's own error text — never the prompt or the user's data.
      const raw = body as { error?: { message?: unknown; code?: unknown } };
      const providerMessage = typeof raw.error?.message === 'string' ? raw.error.message.slice(0, 200) : null;
      const shape = `keys: ${Object.keys(body ?? {}).slice(0, 8).join(',') || 'none'}; choices: ${Array.isArray(body.choices) ? body.choices.length : 'none'}; content type: ${content === null ? 'null' : typeof content}; finish: ${stopReason ?? 'none'}`;
      throw new AiProviderError('invalid_response', `AI provider returned no text (${providerMessage ?? shape})`, { requestId, providerType: typeof raw.error?.code === 'string' ? raw.error.code : null });
    }
    return { text, inputTokens: tokens(body.usage?.prompt_tokens), outputTokens: tokens(body.usage?.completion_tokens), finish, stopReason, requestId, attempts: 1 };
  }
}

export interface RetryOptions {
  readonly maxRetries: number;
  readonly clock: Clock;
  /** Longest Retry-After worth waiting for; a longer one (or a 429 without it, e.g. a spend cap) is not retried. */
  readonly maxRetryAfterMs?: number;
}

/**
 * Retries quick transient failures — overload, 5xx, network errors, 429 with a short Retry-After —
 * with exponential backoff and jitter, inside the request's total time budget. Timeouts, rejected
 * keys and rejected requests are not retried: repeating them would only make the user wait longer.
 */
export class RetryingProvider implements AiProvider {
  readonly name: string;
  readonly model: string;
  private readonly inner: AiProvider;
  private readonly options: RetryOptions;

  constructor(inner: AiProvider, options: RetryOptions) {
    this.inner = inner;
    this.options = options;
    this.name = inner.name;
    this.model = inner.model;
  }

  async complete(request: AiRequest): Promise<AiResponse> {
    const { clock, maxRetries } = this.options;
    const maxRetryAfter = this.options.maxRetryAfterMs ?? 5_000;
    const deadline = clock.now() + request.timeoutMs;
    for (let attempt = 1; ; attempt += 1) {
      const remaining = deadline - clock.now();
      if (remaining < 500) throw new AiProviderError('timeout', 'AI provider did not answer in time');
      try {
        const response = await this.inner.complete({ ...request, timeoutMs: remaining });
        return { ...response, attempts: attempt };
      } catch (error) {
        if (!(error instanceof AiProviderError) || attempt > maxRetries) throw error;
        const retryable = error.kind === 'unavailable' || (error.kind === 'rate_limited' && error.retryAfterMs !== null && error.retryAfterMs <= maxRetryAfter);
        if (!retryable) throw error;
        const backoff = Math.min(4_000, 400 * 2 ** (attempt - 1)) * (0.5 + clock.random() / 2);
        const wait = Math.max(backoff, error.retryAfterMs ?? 0);
        if (clock.now() + wait + 500 >= deadline) throw error;
        await new Promise<void>((resolve) => clock.setTimeout(resolve, wait));
      }
    }
  }
}

export function createAiProvider(
  config: { provider: 'none' | 'anthropic' | 'openai_compatible'; apiKey: string | undefined; model: string | undefined; baseUrl: string; maxRetries: number; reasoningEffort?: string },
  http: OutboundHttp,
  clock: Clock,
): AiProvider | null {
  if (config.model === undefined) return null;
  let provider: AiProvider | null = null;
  if (config.provider === 'anthropic' && config.apiKey !== undefined) {
    provider = new AnthropicProvider({ http, baseUrl: config.baseUrl, apiKey: config.apiKey, model: config.model, now: () => clock.now() });
  } else if (config.provider === 'openai_compatible') {
    provider = new OpenAiCompatibleProvider({ http, baseUrl: config.baseUrl, apiKey: config.apiKey, model: config.model, now: () => clock.now(), reasoningEffort: config.reasoningEffort });
  }
  return provider === null ? null : new RetryingProvider(provider, { maxRetries: config.maxRetries, clock });
}
