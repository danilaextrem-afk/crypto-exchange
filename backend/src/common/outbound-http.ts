/**
 * The ONLY place in the backend that makes outgoing HTTP requests.
 *
 * Every request must match an explicit allow-list rule (origin + method + path prefix) built from
 * the configuration in app.ts. Exchange rules allow only GET on public market-data paths, so this
 * client can not be used to place orders, read accounts or move funds (tests/no-real-trading.test.ts
 * checks both the rules and the absence of any other HTTP client in src/).
 * Redirects are refused (they could leave the allow-list), bodies are size-capped, and every request
 * has a timeout.
 */
export type OutboundMethod = 'GET' | 'POST' | 'DELETE';

export interface OutboundRule {
  /** Scheme + host [+ port], e.g. "https://example.com". */
  readonly origin: string;
  readonly methods: readonly OutboundMethod[];
  readonly pathPrefixes: readonly string[];
}

export interface OutboundResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export class OutboundBlockedError extends Error {
  constructor(method: string, url: string) {
    super(`Outgoing request blocked by the allow-list: ${method} ${safeUrl(url)}`);
    this.name = 'OutboundBlockedError';
  }
}

export class OutboundError extends Error {
  readonly kind: 'timeout' | 'network' | 'too-large';
  constructor(kind: 'timeout' | 'network' | 'too-large', message: string) {
    super(message);
    this.name = 'OutboundError';
    this.kind = kind;
  }
}

/**
 * Origin only, for logs and errors: query strings carry identifiers and some webhook URLs carry a
 * secret in the path (e.g. chat webhooks), so neither is ever logged.
 */
export function safeUrl(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '[invalid url]';
  }
}

export interface OutboundHttpOptions {
  readonly rules: readonly OutboundRule[];
  readonly timeoutMs: number;
  readonly maxBytes: number;
  readonly fetchImpl?: FetchLike;
}

export class OutboundHttp {
  private readonly rules: readonly OutboundRule[];
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly fetchImpl: FetchLike;

  constructor(options: OutboundHttpOptions) {
    this.rules = options.rules.map((rule) => ({ ...rule, origin: new URL(rule.origin).origin }));
    this.timeoutMs = options.timeoutMs;
    this.maxBytes = options.maxBytes;
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
  }

  isAllowed(method: OutboundMethod, url: string): boolean {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return false;
    }
    if (parsed.username !== '' || parsed.password !== '') return false;
    if (parsed.pathname.includes('..') || parsed.pathname.includes('%2e') || parsed.pathname.includes('%2E')) return false;
    return this.rules.some(
      (rule) => rule.origin === parsed.origin && rule.methods.includes(method) && rule.pathPrefixes.some((prefix) => parsed.pathname.startsWith(prefix)),
    );
  }

  async request(
    method: OutboundMethod,
    url: string,
    init: {
      readonly headers?: Record<string, string>;
      readonly body?: string;
      readonly timeoutMs?: number;
      /** Larger cap for one request (e.g. a database snapshot); never above what the caller expects. */
      readonly maxBytes?: number;
      /** 'manual' returns a 3xx as is (with its Location) so the caller can check the target against the allow-list. */
      readonly redirect?: 'error' | 'manual';
    } = {},
  ): Promise<OutboundResponse> {
    if (!this.isAllowed(method, url)) throw new OutboundBlockedError(method, url);
    const maxBytes = init.maxBytes ?? this.maxBytes;
    const timeout = AbortSignal.timeout(init.timeoutMs ?? this.timeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        redirect: init.redirect ?? 'error',
        signal: timeout,
        headers: { 'user-agent': 'VeltriX-backend/1.0', ...init.headers },
        ...(init.body !== undefined ? { body: init.body } : {}),
      });
    } catch (error) {
      if (timeout.aborted) throw new OutboundError('timeout', `Request timed out: ${method} ${safeUrl(url)}`);
      throw new OutboundError('network', `Request failed: ${method} ${safeUrl(url)} (${error instanceof Error ? error.message : 'network error'})`);
    }
    const declared = Number(response.headers.get('content-length') ?? '0');
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel();
      throw new OutboundError('too-large', `Response too large: ${safeUrl(url)}`);
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      if (response.body !== null) {
        for await (const chunk of response.body) {
          size += chunk.byteLength;
          if (size > maxBytes) {
            throw new OutboundError('too-large', `Response too large: ${safeUrl(url)}`);
          }
          chunks.push(chunk);
        }
      }
    } catch (error) {
      if (error instanceof OutboundError) throw error;
      if (timeout.aborted) throw new OutboundError('timeout', `Request timed out: ${method} ${safeUrl(url)}`);
      throw new OutboundError('network', `Response interrupted: ${safeUrl(url)}`);
    }
    return { status: response.status, headers: response.headers, text: Buffer.concat(chunks).toString('utf8') };
  }
}
