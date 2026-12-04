import assert from 'node:assert/strict';
import { base32Decode, hotp, totpStep } from '../src/security/totp.ts';
import { request } from 'node:http';
import { createApp } from '../src/app.ts';
import type { App, AppDeps } from '../src/app.ts';
import { silentLogger } from '../src/common/logger.ts';
import type { Logger } from '../src/common/logger.ts';
import { loadConfig } from '../src/config/config.ts';
import type { WsServerMessage } from '../src/contracts/api-types.ts';
import type { MarketDataService } from '../src/market-data/market-data-service.ts';

export async function waitFor<T>(probe: () => T | null | undefined | false | Promise<T | null | undefined | false>, timeoutMs = 5_000, label = 'condition'): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== null && value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export interface Stack {
  readonly app: App;
  readonly base: string;
  readonly wsUrl: string;
  readonly port: number;
}

/** Fast, deterministic settings for tests. Real sockets, real HTTP, real SQLite (in memory). */
export const TEST_ENV: Readonly<Record<string, string>> = {
  NODE_ENV: 'test',
  HOST: '127.0.0.1',
  PORT: '0',
  LOG_LEVEL: 'silent',
  DATABASE_PATH: ':memory:',
  MARKET_PAIRS: 'BTC/USDT',
  INSTRUMENTS_FETCH: 'false',
  PASSWORD_SCRYPT_COST: '10',
  ALLOW_INSECURE_FEED: 'true',
  MARKET_STALE_MS: '600',
  RECONNECT_BASE_MS: '100',
  RECONNECT_MAX_MS: '400',
  HEARTBEAT_INTERVAL_MS: '1000',
  HEARTBEAT_TIMEOUT_MS: '2500',
  SUBSCRIBE_TIMEOUT_MS: '1500',
  CONNECT_TIMEOUT_MS: '1500',
  WS_BROADCAST_INTERVAL_MS: '50',
  RATE_LIMIT_BURST: '10000',
  RATE_LIMIT_PER_SEC: '10000',
  ORDER_RATE_LIMIT_BURST: '1000',
  ORDER_RATE_LIMIT_PER_SEC: '1000',
  AUTH_RATE_LIMIT_BURST: '10000',
  AUTH_RATE_LIMIT_PER_MIN: '10000',
  EMAIL_VERIFICATION: 'off',
};

export async function startStack(feedUrl: string, env: Record<string, string> = {}, logger: Logger = silentLogger, deps: AppDeps = {}): Promise<Stack> {
  // The local fake feed serves REST as well. Never default E2E market reads
  // to the public venue when the feed itself is loopback.
  const feed = new URL(feedUrl);
  const local = feed.hostname === '127.0.0.1' || feed.hostname === 'localhost' || feed.hostname === '[::1]';
  const restUrl = local ? `${feed.protocol === 'wss:' ? 'https:' : 'http:'}//${feed.host}` : 'http://127.0.0.1:1';
  const config = loadConfig({ ...TEST_ENV, BYBIT_WS_URL: feedUrl, BYBIT_REST_URL: restUrl, ...env });
  const app = createApp(config, { logger, ...deps });
  const { port } = await app.start();
  return { app, port, base: `http://127.0.0.1:${port}`, wsUrl: `ws://127.0.0.1:${port}${config.ws.path}` };
}

/** Market data service of the default (first) pair. */
export function market(stack: Stack): MarketDataService {
  return stack.app.hub.defaultPair.market;
}

export async function waitLive(stack: Stack): Promise<void> {
  await waitFor(() => stack.app.hub.pairs.every((p) => p.market.getState().status === 'live'), 5_000, 'market live');
}

export interface JsonResponse {
  readonly status: number;
  readonly headers: Headers;
  /** Deliberately loose in tests only: each test asserts the exact fields it relies on. */
  readonly body: any;
}

export async function http(stack: Stack, path: string, init: RequestInit = {}): Promise<JsonResponse> {
  const response = await fetch(stack.base + path, init);
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text === '' ? null : JSON.parse(text) };
}

export function json(method: 'POST' | 'PATCH' | 'DELETE', body: unknown, headers: Record<string, string> = {}): RequestInit {
  return { method, headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) };
}

export function jsonPost(body: unknown, headers: Record<string, string> = {}): RequestInit {
  return json('POST', body, headers);
}

let userCounter = 0;

export interface TestUser {
  readonly email: string;
  readonly password: string;
  readonly token: string;
  readonly userId: string;
  readonly auth: Record<string, string>;
}

export async function register(stack: Stack, overrides: { email?: string; password?: string; displayName?: string } = {}): Promise<TestUser> {
  userCounter += 1;
  const email = overrides.email ?? `user${userCounter}.${Date.now()}@example.com`;
  const password = overrides.password ?? 'test-pass-1';
  const res = await http(stack, '/v1/auth/register', jsonPost({ email, password, ...(overrides.displayName ? { displayName: overrides.displayName } : {}) }));
  if (res.status !== 201) throw new Error(`register failed: ${res.status} ${JSON.stringify(res.body)}`);
  const token = res.body.data.session.token as string;
  return { email, password, token, userId: res.body.data.user.id as string, auth: { authorization: `Bearer ${token}` } };
}

/** Minimal test client on top of Node's built-in (undici) WebSocket: a real, independent RFC 6455 client. */
export class TestWsClient {
  readonly messages: WsServerMessage[] = [];
  closed: { code: number } | null = null;
  private readonly ws: WebSocket;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.onmessage = (event) => this.messages.push(JSON.parse(String(event.data)) as WsServerMessage);
    ws.onclose = (event) => {
      this.closed = { code: event.code };
    };
  }

  static async connect(url: string): Promise<TestWsClient> {
    const ws = new WebSocket(url);
    const client = new TestWsClient(ws);
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error('WebSocket connection failed'));
    });
    return client;
  }

  send(message: unknown): void {
    this.ws.send(typeof message === 'string' ? message : JSON.stringify(message));
  }

  async next<T extends WsServerMessage['type']>(type: T, after = 0, timeoutMs = 3_000, where: (m: Extract<WsServerMessage, { type: T }>) => boolean = () => true): Promise<Extract<WsServerMessage, { type: T }>> {
    return waitFor(
      () => this.messages.slice(after).find((m): m is Extract<WsServerMessage, { type: T }> => m.type === type && where(m as Extract<WsServerMessage, { type: T }>)),
      timeoutMs,
      `ws message ${type}`,
    );
  }

  close(): void {
    this.ws.close();
  }
}

/** Raw upgrade request, to check handshake rejections (status codes) precisely. */
export function rawUpgrade(port: number, path: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1',
      port,
      path,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        ...headers,
      },
    });
    req.on('upgrade', (_res, socket) => {
      socket.destroy();
      resolve(101);
    });
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}


/** Obtain a new, second-factor-authenticated session, rather than elevating the enrolment token. */
export async function signInWithTotp(stack: Stack, user: TestUser, secret: string, now = Date.now()): Promise<TestUser> {
  const login = await http(stack, '/v1/auth/login', jsonPost({ email: user.email, password: user.password }));
  assert.equal(login.body.error.code, 'MFA_REQUIRED');
  const done = await http(stack, '/v1/auth/mfa', jsonPost({ challenge: login.body.error.details.challenge, code: hotp(base32Decode(secret), totpStep(now)) }));
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const token = done.body.data.session.token as string;
  return { ...user, token, auth: { authorization: `Bearer ${token}` } };
}
