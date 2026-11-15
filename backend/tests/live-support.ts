/** Shared set-up of the LIVE tests: a mock Bybit V5, an in-memory database and a module with OPEN gates. */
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

export function gatesDoc(overrides: Record<string, unknown> = {}, venueEnv = 'testnet'): string {
  const gate = (name: string) => ({ status: 'PASSED', evidence: [`docs/live/evidence/${name}.md`], signedBy: 'Test Owner', signedAt: '2026-01-01T00:00:00Z' });
  return JSON.stringify({ version: 1, venue: 'bybit', venueEnv, gates: { technical: gate('technical'), security: gate('security'), financial: gate('financial'), integration: gate('integration'), legal: gate('legal'), operations: gate('operations'), ...overrides } });
}

export function liveConfig(mock: MockBybitV5 | null, env: Record<string, string> = {}): LiveConfig {
  const config = loadConfig({
    NODE_ENV: 'test',
    LIVE_TRADING_ENABLED: 'true',
    ...(mock !== null ? { LIVE_BYBIT_REST_URL: mock.url, LIVE_BYBIT_WS_URL: mock.wsUrl } : {}),
    LIVE_GATES_FILE: GATES_PATH,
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
  readonly gateFile: { text: string | null };
  readonly compliance: { allowed: boolean };
  readonly strong: { ok: boolean };
  readonly secrets: ServerSecrets;
  user(id?: string): string;
  close(): Promise<void>;
}

let counter = 0;

export async function liveHarness(options: { env?: Record<string, string>; deps?: Partial<LiveTradingDeps>; logger?: Logger } = {}): Promise<LiveHarness> {
  const mock = new MockBybitV5();
  await mock.start();
  const db = openDatabase(':memory:');
  const logs: string[] = [];
  const logger = options.logger ?? createLogger({ level: 'debug', sink: (line) => logs.push(line) });
  const flags = { live_trading: true, live_derivatives: false };
  const gateFile: { text: string | null } = { text: gatesDoc() };
  const compliance = { allowed: true };
  const strong = { ok: true };
  const secrets = new ServerSecrets(db, 'test-server-secret-'.padEnd(48, 'x'));
  const live = createLiveMode({
    config: liveConfig(mock, options.env),
    db,
    clock: systemClock,
    logger,
    secrets,
    flags: { isLiveOn: (key) => flags[key] },
    strongAuth: () => strong.ok,
    compliance: { evaluate: (_u: string, action: 'live.link_account' | 'live.trade_spot' | 'live.trade_derivatives') => (compliance.allowed ? { allowed: true as const, action, evaluatedAt: Date.now() } : { allowed: false as const, action, evaluatedAt: Date.now(), reasons: ['KYC_NOT_STARTED' as const, 'SANCTIONS_MATCH' as const] }) },
    priceReference: () => '60000',
    readFile: (path) => (path === GATES_PATH ? gateFile.text : null),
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
