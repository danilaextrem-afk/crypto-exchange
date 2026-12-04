/** Shared set-up of the LIVE tests: a mock Bybit V5, an in-memory database and a module with OPEN gates. */
import { generateKeyPairSync, sign } from 'node:crypto';
import { systemClock } from '../src/common/clock.ts';
import { createLogger } from '../src/common/logger.ts';
import type { Logger } from '../src/common/logger.ts';
import { loadConfig } from '../src/config/config.ts';
import type { LiveConfig } from '../src/config/config.ts';
import { openDatabase } from '../src/db/database.ts';
import type { Database } from '../src/db/database.ts';
import { createLiveMode } from '../src/api/mode-router.ts';
import type { LiveTradingDeps, LiveTradingModule } from '../src/api/mode-router.ts';
import { ServerSecrets } from '../src/security/server-secrets.ts';
import { MockBybitV5 } from './mock-bybit-v5.ts';

export const GATES_PATH = '/virtual/live-gates.json';

/** The test signing key of the gates file (Ed25519). The public half goes into LIVE_GATES_PUBLIC_KEY. */
const GATES_KEYS = generateKeyPairSync('ed25519');
export const GATES_PUBLIC_KEY = GATES_KEYS.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
export function signGates(text: string): string {
  return sign(null, Buffer.from(text, 'utf8'), GATES_KEYS.privateKey).toString('base64');
}
/** readFile for the gates file and its detached signature (signed on the fly unless overridden). */
export function gatesReader(state: { text: string | null; signature?: string | null }): (path: string) => string | null {
  return (path) => {
    if (path === GATES_PATH) return state.text;
    if (path === `${GATES_PATH}.sig`) return state.signature !== undefined ? state.signature : state.text === null ? null : signGates(state.text);
    return null;
  };
}

export function gatesDoc(overrides: Record<string, unknown> = {}, venueEnv = 'testnet'): string {
  const gate = (name: string) => ({
    status: 'PASSED', evidence: [`docs/live/evidence/${name}.md`], signedBy: 'Test Owner',
    signedAt: '2026-01-01T00:00:00Z', expiresAt: '2099-01-01T00:00:00Z',
  });
  return JSON.stringify({ version: 1, sequence: 1, venue: 'bybit', venueEnv, gates: { technical: gate('technical'), security: gate('security'), financial: gate('financial'), integration: gate('integration'), legal: gate('legal'), operations: gate('operations'), ...overrides } });
}

export function liveConfig(mock: MockBybitV5 | null, env: Record<string, string> = {}): LiveConfig {
  const config = loadConfig({
    NODE_ENV: 'test',
    LIVE_TRADING_ENABLED: 'true',
    ...(mock !== null ? { LIVE_BYBIT_REST_URL: mock.url, LIVE_BYBIT_WS_URL: mock.wsUrl } : {}),
    LIVE_GATES_FILE: GATES_PATH,
    LIVE_GATES_PUBLIC_KEY: GATES_PUBLIC_KEY,
    LIVE_MAX_DAILY_NOTIONAL_PER_USER: '100000',
    LIVE_MAX_DAILY_NOTIONAL_GLOBAL: '1000000',
    LIVE_ALLOWED_SYMBOLS: 'BTCUSDT',
    LIVE_UNKNOWN_GRACE_MS: '10000',
    LIVE_RECONCILE_INTERVAL_MS: '5000',
    ...env,
  });
  if (config.live === undefined) throw new Error('no live config');
  return config.live;
}

export interface LiveHarness {
  readonly mock: MockBybitV5;
  readonly db: Database;
  readonly live: LiveTradingModule;
  readonly logs: string[];
  readonly flags: { live_trading: boolean; live_derivatives: boolean };
  readonly gateFile: { text: string | null; signature?: string | null };
  readonly price: { value: string | null; observedAt: number | null };
  readonly compliance: { allowed: boolean };
  readonly strong: { ok: boolean };
  readonly secrets: ServerSecrets;
  user(id?: string): string;
  close(): Promise<void>;
}

let counter = 0;

export async function liveHarness(options: { env?: Record<string, string>; deps?: Partial<LiveTradingDeps>; logger?: Logger; externalSecret?: boolean } = {}): Promise<LiveHarness> {
  const mock = new MockBybitV5();
  await mock.start();
  const db = openDatabase(':memory:');
  const logs: string[] = [];
  const logger = options.logger ?? createLogger({ level: 'debug', sink: (line) => logs.push(line) });
  const flags = { live_trading: true, live_derivatives: false };
  const gateFile: { text: string | null; signature?: string | null } = { text: gatesDoc() };
  const price: { value: string | null; observedAt: number | null } = { value: '60000', observedAt: null };
  const compliance = { allowed: true };
  const strong = { ok: true };
  const secrets = options.externalSecret === false ? new ServerSecrets(db) : new ServerSecrets(db, 'test-server-secret-'.padEnd(48, 'x'));
  const live = createLiveMode({
    config: liveConfig(mock, options.env),
    db,
    clock: systemClock,
    logger,
    secrets,
    flags: { isLiveOn: (key) => flags[key] },
    strongAuth: () => strong.ok,
    compliance: { evaluate: (_u: string, action: 'live.link_account' | 'live.trade_spot' | 'live.trade_derivatives') => (compliance.allowed ? { allowed: true as const, action, evaluatedAt: Date.now() } : { allowed: false as const, action, evaluatedAt: Date.now(), reasons: ['KYC_NOT_STARTED' as const, 'SANCTIONS_MATCH' as const] }) },
    priceReference: () => (price.value === null ? null : { price: price.value, observedAt: price.observedAt ?? Date.now() }),
    readFile: gatesReader(gateFile),
    venueTimeoutMs: 400,
    streamTiming: { reconnect: { baseMs: 50, maxMs: 200 }, stepTimeoutMs: 2_000, pingIntervalMs: 1_000, heartbeatTimeoutMs: 5_000 },
    ...options.deps,
  });
  return {
    mock,
    db,
    live,
    logs,
    flags,
    gateFile,
    price,
    compliance,
    strong,
    secrets,
    user(id?: string) {
      counter += 1;
      const userId = id ?? `usr_live-test-${counter}-${Date.now()}`;
      db.run('INSERT INTO users (id, email, display_name, password_hash, created_at, updated_at, password_changed_at) VALUES (?, ?, ?, ?, ?, ?, ?)', userId, `${userId}@example.com`, 'Live Tester', 'x', 1, 1, 1);
      return userId;
    },
    async close() {
      live.stop();
      await mock.stop();
      db.close();
    },
  };
}

export const KEY = { apiKey: 'TESTKEYabcdef1234', apiSecret: 'TESTSECRETghijklmnopqrstuvwxyz0123456789' };
