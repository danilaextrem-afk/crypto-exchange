/**
 * Guard suite: real order execution is possible ONLY through src/live-trading, and only when every
 * activation gate holds. Replaces the DEMO-only guard of the earlier releases with stronger rules:
 *
 *  1. private / trading venue endpoints, key headers and private streams are referenced only inside
 *     src/live-trading/ (the DEMO side still reads Bybit's PUBLIC market data only);
 *  2. with the default configuration every LIVE gate is closed and the adapter's HTTP transport and
 *     WebSocket factory are never invoked (also proven route by route in tests/live-http.test.ts);
 *  3. no deposit / withdrawal / transfer / custody endpoint exists anywhere (VeltriX holds no client funds);
 *  4. DEMO modules never import live-trading and vice versa; only the mode router (src/api/mode-router.ts)
 *     imports src/live-trading; LIVE SQL touches live_* tables only and DEMO SQL never touches them;
 *     a LIVE order lifecycle leaves every non-LIVE table untouched, and DEMO trading leaves live_* empty.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { outboundRules } from '../src/app.ts';
import { systemClock } from '../src/common/clock.ts';
import { silentLogger } from '../src/common/logger.ts';
import { loadConfig } from '../src/config/config.ts';
import { openDatabase } from '../src/db/database.ts';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import { createLiveMode } from '../src/api/mode-router.ts';
import { BYBIT_LIVE_PATHS, bybitLiveRules } from '../src/live-trading/bybit/transport.ts';
import type { VenueTransport } from '../src/live-trading/bybit/transport.ts';
import { LiveClosedError } from '../src/live-trading/gated-venue.ts';
import { ServerSecrets } from '../src/security/server-secrets.ts';
import type { Stack } from './e2e-support.ts';
import { http, jsonPost, register, startStack, waitLive } from './e2e-support.ts';
import { KEY, liveHarness } from './live-support.ts';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith('.ts') ? [path] : [];
  });
}

const stripComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const sources = files(SRC).map((path) => {
  const text = readFileSync(path, 'utf8');
  return { path: path.slice(SRC.length).replace(/\\/g, '/'), text, code: stripComments(text) };
});
const isLive = (path: string): boolean => path.startsWith('live-trading/');
const DEMO_DIRS = ['demo-trading/', 'accounting/', 'futures/', 'funding/', 'portfolio/', 'journal/', 'spread-engine/', 'order-book/'];
const isDemo = (path: string): boolean => DEMO_DIRS.some((d) => path.startsWith(d));

/** [pattern, what, may it appear inside src/live-trading?, other files allowed to contain it] */
const VENUE_PRIVATE: Array<[RegExp, string, readonly string[]]> = [
  [/\/v5\/(order|position|account|execution|user|spot-margin|lending|ins-loan|broker)\b/i, 'Bybit trading/account endpoint', []],
  [/v5\/private|stream(-testnet)?\.bybit\.com\/v5\/private/i, 'Bybit private stream', []],
  // common/logger.ts names the header only to REDACT it from logs.
  [/X-BAPI-|BYBIT_API_(KEY|SECRET)|BYBIT_SECRET/i, 'exchange API key header / variable', ['common/logger.ts']],
  [/api2\.bybit\.com|\/oauth\/v1\//i, 'Bybit broker OAuth endpoint', []],
  [/api\.bybit\.com|api\.bytick\.com|api-testnet\.bybit\.com/i, 'Bybit REST host', ['config/config.ts']],
];

describe('Guard 1: private venue endpoints only inside src/live-trading', () => {
  it('scans every backend source file', () => {
    assert.ok(sources.length >= 40, `found ${sources.length} files`);
    assert.ok(sources.some((s) => isLive(s.path)));
  });

  for (const [pattern, what, allowed] of VENUE_PRIVATE) {
    it(`no ${what} outside src/live-trading${allowed.length > 0 ? ` (and ${allowed.join(', ')})` : ''}`, () => {
      const hits = sources.filter((s) => pattern.test(s.text) && !isLive(s.path) && !allowed.includes(s.path)).map((s) => s.path);
      assert.deepEqual(hits, []);
    });
  }

  it('only the Bybit adapter of src/live-trading names the private hosts; the DEMO side streams public data only', () => {
    const urls = sources.flatMap((s) => [...s.text.matchAll(/wss?:\/\/[^'"`\s]+/g)].map((m) => ({ path: s.path, url: m[0] })));
    const external = urls.filter((u) => !u.url.includes('127.0.0.1') && !u.url.includes('${') && !u.url.includes('.local') && !u.url.includes('.invalid'));
    assert.deepEqual([...new Set(external.filter((u) => !isLive(u.path)).map((u) => u.url))], ['wss://stream.bybit.com/v5/public/spot']);
    assert.deepEqual([...new Set(external.filter((u) => isLive(u.path)).map((u) => `${u.path} ${u.url}`))].sort(), [
      'live-trading/bybit/bybit-v5-venue.ts wss://stream-testnet.bybit.com/v5/private',
      'live-trading/bybit/bybit-v5-venue.ts wss://stream.bybit.com/v5/private',
    ]);
  });

  it('every outgoing HTTP request still goes through the one allow-listed client', () => {
    const offenders = sources.filter((s) => /\bfetch\s*\(/.test(s.code) && s.path !== 'common/outbound-http.ts').map((s) => s.path);
    assert.deepEqual(offenders, []);
    assert.deepEqual(sources.filter((s) => /from 'node:https'|import\s+(\*\s+as\s+)?\w+\s+from\s+'node:http'|import\s*\{[^}]*\b(request|get)\b[^}]*\}\s*from\s*'node:https?'/.test(s.code)).map((s) => s.path), []);
    assert.deepEqual(sources.filter((s) => /\bnet\.(connect|createConnection)\(|from 'node:net'.*\b(connect|createConnection)\b/.test(s.code)).map((s) => s.path), []);
  });

  it('the main allow-list still gives the exchange GET on public market data only (LIVE has its own client)', () => {
    for (const env of [{}, { LIVE_TRADING_ENABLED: 'true' }, { AI_PROVIDER: 'anthropic', AI_API_KEY: 'k'.repeat(30), AI_MODEL: 'm-1', SUPPORT_WEBHOOK_URL: 'https://hooks.example.com/x' }]) {
      const exchange = outboundRules(loadConfig(env)).filter((r) => /bybit|bytick/.test(r.origin));
      assert.equal(exchange.length, 1);
      assert.deepEqual(exchange[0]?.methods, ['GET']);
      assert.deepEqual(exchange[0]?.pathPrefixes, ['/v5/market/']);
    }
  });

  it('reference venues (OKX, Kraken, Coinbase) are read through public endpoints only', () => {
    const pattern = /OK-ACCESS-|CB-ACCESS-|API-Sign\b|\/api\/v5\/(trade|account|asset|users)\b|\/0\/private\/|\/(orders|accounts|fills)\b.*coinbase/i;
    // Bybit's own X-BAPI-SIGN header (src/live-trading) contains "API-SIGN" by coincidence.
    assert.deepEqual(sources.filter((s) => pattern.test(s.code) && !isLive(s.path)).map((s) => s.path), []);
  });

  it('the production code never loads the local imitations from src/dev', () => {
    assert.deepEqual(sources.filter((s) => !s.path.startsWith('dev/') && /from '\.{1,2}\/(\.\.\/)*dev\//.test(s.text)).map((s) => s.path), []);
  });
});

describe('Guard 2: closed by default, nothing sent', () => {
  it('a LIVE module with the default configuration refuses every venue call before the transport', async () => {
    const calls: string[] = [];
    const spy: VenueTransport = async (r) => {
      calls.push(r.url);
      throw new Error('must not be called');
    };
    const db = openDatabase(':memory:');
    try {
      const live = createLiveMode({ config: loadConfig({}).live, db, clock: systemClock, logger: silentLogger, secrets: new ServerSecrets(db), flags: { isLiveOn: () => false }, strongAuth: () => false, priceReference: () => null, transport: spy, wsFactory: () => { calls.push('ws'); throw new Error('no'); } });
      const g = live.gates.global();
      assert.equal(g.open, false);
      assert.deepEqual(g.reasons.map((r) => r.code), ['LIVE_ENV_DISABLED', 'GATES_FILE_MISSING', 'FLAG_LIVE_TRADING_OFF']);
      const user = live.gates.forUser('usr_nobody', { requireLink: true, action: 'live.trade_spot', sessionId: 'ses_none' });
      assert.deepEqual(user.reasons.map((r) => r.code).slice(-3), ['ACCOUNT_NOT_LINKED', 'STRONG_AUTH_REQUIRED', 'COMPLIANCE_DENIED']);
      assert.deepEqual(user.reasons.at(-1)?.compliance, ['LIVE_TRADING_DISABLED'], 'no compliance gate wired = deny everything');
      const creds = { apiKey: 'x'.repeat(16), apiSecret: 'y'.repeat(32) };
      const attempts: Array<() => Promise<unknown>> = [
        () => live.venue.getBalances(creds),
        () => live.venue.getOpenOrders(creds, 'spot'),
        () => live.venue.getOrderHistory(creds, 'spot'),
        () => live.venue.getExecutions(creds, { category: 'spot' }),
        () => live.venue.getPositions(creds, 'linear'),
        () => live.venue.placeOrder(creds, { category: 'spot', symbol: 'BTCUSDT', side: 'BUY', orderType: 'LIMIT', qty: '1', price: '1', timeInForce: 'GTC', orderLinkId: 'vx-guard' }),
        () => live.venue.amendOrder(creds, { category: 'spot', symbol: 'BTCUSDT', orderLinkId: 'vx-guard', qty: null, price: '2' }),
        () => live.venue.cancelOrder(creds, { category: 'spot', symbol: 'BTCUSDT', orderLinkId: 'vx-guard' }),
        () => live.venue.getOrderStatus(creds, { category: 'spot', symbol: 'BTCUSDT', orderLinkId: 'vx-guard' }),
        () => live.venue.getInstrument('spot', 'BTCUSDT'),
        () => live.venue.getKeyInfo(creds),
        async () => live.venue.openPrivateStream(creds, () => undefined),
      ];
      for (const attempt of attempts) await assert.rejects(attempt(), LiveClosedError);
      await live.tick();
      assert.deepEqual(calls, []);
    } finally {
      db.close();
    }
  });

  it('env LIVE_TRADING_ENABLED alone opens nothing; each gate is checked independently', async () => {
    const h = await liveHarness();
    try {
      assert.equal(h.live.gates.global().open, true, 'test harness opens all gates');
      h.flags.live_trading = false;
      assert.deepEqual(h.live.gates.global().reasons, [{ code: 'FLAG_LIVE_TRADING_OFF' }]);
      h.flags.live_trading = true;
      h.gateFile.text = null;
      assert.ok(h.live.gates.global().reasons.some((r) => r.code === 'GATES_FILE_MISSING'));
      const { gatesDoc } = await import('./live-support.ts');
      const rejected = [
        { gate: 'legal', change: { status: 'PENDING' } },
        { gate: 'security', change: { evidence: [] } },
        { gate: 'financial', change: { signedAt: '2999-01-01T00:00:00Z' } },
      ];
      for (const [index, { gate, change }] of rejected.entries()) {
        const file = JSON.parse(gatesDoc());
        file.sequence = index + 2;
        Object.assign(file.gates[gate], change);
        h.gateFile.text = JSON.stringify(file);
        assert.deepEqual(h.live.gates.global().reasons, [{ code: 'GATE_NOT_PASSED', gate }]);
      }
      h.gateFile.text = gatesDoc({}, 'mainnet');
      assert.deepEqual(h.live.gates.global().reasons, [{ code: 'GATES_ENV_MISMATCH' }]);
    } finally {
      await h.close();
    }
  });

  it('closed admin flag (kill switch): no create or amend is ever sent; cancel reaches the venue only for an existing order', async () => {
    const h = await liveHarness();
    try {
      h.mock.addKey(KEY);
      const user = h.user();
      await h.live.apiKeys.link(user, KEY);
      const { order } = await h.live.orders.place(user, { idempotencyKey: 'idem-guard-kill', category: 'spot', symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', qty: '0.001', price: '50000', timeInForce: 'GTC' });
      h.flags.live_trading = false;
      const writes = () => h.mock.requests.filter((r) => r.path === '/v5/order/create' || r.path === '/v5/order/amend').length;
      const before = writes();
      const creds = h.live.links.credentials(user)!.creds;
      await assert.rejects(h.live.venue.placeOrder(creds, { category: 'spot', symbol: 'BTCUSDT', side: 'BUY', orderType: 'LIMIT', qty: '0.001', price: '50000', timeInForce: 'GTC', orderLinkId: 'vx-guard-closed' }), LiveClosedError);
      await assert.rejects(h.live.venue.amendOrder(creds, { category: 'spot', symbol: 'BTCUSDT', orderLinkId: order.orderLinkId, qty: null, price: '49000' }), LiveClosedError);
      await assert.rejects(h.live.orders.place(user, { idempotencyKey: 'idem-guard-kil2', category: 'spot', symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', qty: '0.001', price: '50000', timeInForce: 'GTC' }), LiveClosedError);
      assert.equal(writes(), before);
      // The service cancels only orders it holds for this user (unknown or foreign ids are 404 before any venue call).
      await assert.rejects(h.live.orders.cancel(h.user(), order.orderId), (e: Error & { code?: string }) => e.code === 'NOT_FOUND');
      assert.equal((await h.live.orders.cancel(user, order.orderId)).state, 'CANCELLED');
    } finally {
      await h.close();
    }
  });

  it('a pinned gates file must match its SHA-256', async () => {
    const h = await liveHarness({ env: { LIVE_GATES_SHA256: createHash('sha256').update('something else').digest('hex') } });
    try {
      assert.deepEqual(h.live.gates.global().reasons, [{ code: 'GATES_FILE_HASH_MISMATCH' }]);
    } finally {
      await h.close();
    }
  });
});

describe('Guard 3: no deposit, withdrawal, transfer or custody endpoint', () => {
  it('no source names a venue asset / withdrawal / transfer / deposit endpoint', () => {
    const pattern = /\/v5\/asset\b|\/v5\/(fiat|broker\/[a-z-]*transfer)|\/withdraw|\/deposit|universal-transfer|inter-transfer/i;
    assert.deepEqual(sources.filter((s) => pattern.test(s.code)).map((s) => s.path), []);
  });

  it('the LIVE client can reach only the documented trading and read paths', () => {
    const all = [...BYBIT_LIVE_PATHS.GET, ...BYBIT_LIVE_PATHS.POST];
    assert.ok(all.every((p) => /^\/v5\/(market\/(time|instruments-info)|order\/(realtime|history|create|amend|cancel)|execution\/list|account\/wallet-balance|position\/list|user\/query-api)$/.test(p)), all.join(','));
    assert.ok(bybitLiveRules('https://api.bybit.com').every((r) => r.pathPrefixes.every((p) => !/asset|withdraw|transfer|deposit/i.test(p))));
  });

  it('no HTTP route moves funds', () => {
    const routeFiles = sources.filter((s) => s.path === 'api/http-api.ts' || s.path === 'api/passkey-routes.ts' || s.path === 'live-trading/live-routes.ts' || s.path === 'community/community-routes.ts');
    const patterns = routeFiles.flatMap((s) => [...s.text.matchAll(/pattern: \/\^(.+?)\$\//g)].map((m) => m[1] ?? ''));
    assert.ok(patterns.length >= 40);
    assert.deepEqual(patterns.filter((p) => /withdraw|deposit|transfer|payout|custody/i.test(p)), []);
  });

  it('"withdraw" / "transfer(" appear only in offline sandbox funding and in the LIVE key-permission check', () => {
    const allowed = [
      'funding/chain-adapter.ts', 'funding/processing.ts', 'funding/sandbox-chain.ts',
      'funding/sandbox-spot-withdrawals.ts', 'funding/sandbox-spot-withdrawal-dispatch.ts',
      'funding/sandbox-withdrawal-simulator.ts', 'funding/synthetic-custody-network.ts', 'db/migrations.ts', 'exchange/spot-ledger.ts',
      'exchange/spot-integrity.ts', 'exchange/spot-transfer.ts', 'ops/spot-restore-schema.ts', 'live-trading/access.ts',
    ];
    // The public capability response names a closed flag. An expression or call is still forbidden.
    const withoutMetadata = (s: (typeof sources)[number]) => {
      if (s.path === 'api/http-api.ts') return s.code.replace(/\bwithdrawals: closed(?=,)/g, '');
      if (s.path === 'db/database.ts') return s.code.replace("name: 'offline synthetic spot withdrawal reserves'", '');
      return s.code;
    };
    assert.deepEqual(sources.filter((s) => /withdraw|transfer\s*\(/i.test(withoutMetadata(s)) && !allowed.includes(s.path) && !s.path.startsWith('custody/')).map((s) => s.path), []);
    // `custody/` is the isolated-controls library. It may NAME these operations to guard them; what it may contain is
    // restricted separately by tests/custody/custody-guards.test.ts (no network, no routes, no key material, no child processes).
    assert.deepEqual(sources.filter((s) => /wallet-balance/.test(s.code) && !s.path.startsWith('live-trading/bybit/')).map((s) => s.path), []);
    assert.deepEqual(sources.filter((s) =>
      /['"][^'"]*\/sandbox-(?:spot-withdrawal(?:s|-dispatch)|withdrawal-simulator)\.ts['"]/.test(s.code)).map((s) => s.path),
    ['funding/sandbox-spot-withdrawal-dispatch.ts']);
    assert.deepEqual(sources.filter(s => /\/spot-transfer\.ts/.test(s.code)).map(s => s.path), []);
  });

  it('every DEMO money object is still labelled DEMO by type; LIVE types are separate', () => {
    const contracts = readFileSync(new URL('../src/contracts/api-types.ts', import.meta.url), 'utf8');
    for (const name of ['DemoAccount', 'DemoTrade', 'DemoOrder', 'DemoLedgerEntry', 'DemoPortfolio']) {
      const body = new RegExp(`export interface ${name} \\{([\\s\\S]*?)\\n\\}`).exec(contracts)?.[1] ?? '';
      assert.match(body, /mode: DemoMode;/, name);
    }
    assert.doesNotMatch(contracts, /\bLIVE\b|live_/);
  });
});

describe('Guard 4: SANDBOX and LIVE never cross', () => {
  const importsOf = (text: string): string[] => [...text.matchAll(/from '([^']+)'/g)].map((m) => m[1] ?? '');

  it('DEMO modules never import live-trading', () => {
    assert.deepEqual(sources.filter((s) => isDemo(s.path) && importsOf(s.text).some((i) => i.includes('live-trading'))).map((s) => s.path), []);
  });

  it('live-trading never imports a DEMO module', () => {
    assert.deepEqual(sources.filter((s) => isLive(s.path) && importsOf(s.text).some((i) => DEMO_DIRS.some((d) => i.includes(`/${d}`) || i.includes(`../${d}`)))).map((s) => s.path), []);
  });

  it('outside src/live-trading only the mode router imports it', () => {
    assert.deepEqual(sources.filter((s) => !isLive(s.path) && importsOf(s.text).some((i) => i.includes('live-trading'))).map((s) => s.path), ['api/mode-router.ts']);
  });

  it('LIVE SQL touches live_* tables only; no other source mentions a live_ table', () => {
    const tableRefs = (text: string): string[] => [...text.matchAll(/\b(?:FROM|INTO|UPDATE|JOIN|TABLE)\s+([a-z_]+)/g)].map((m) => m[1] ?? '').filter((t) => t !== 'sqlite_master');
    for (const s of sources.filter((x) => isLive(x.path))) {
      const bad = tableRefs(s.code).filter((t) => !t.startsWith('live_') && !(s.path === 'live-trading/store.ts' && t === 'feature_flags'));
      assert.deepEqual(bad, [], s.path);
    }
    assert.deepEqual(sources.filter((s) => !isLive(s.path) && !['db/migrations.ts', 'admin/feature-flags.ts'].includes(s.path) && /\blive_[a-z_]+\b/.test(s.code) && /\b(FROM|INTO|UPDATE)\s+live_/.test(s.code)).map((s) => s.path), []);
  });

  it('a LIVE order lifecycle leaves every non-LIVE table unchanged (database level)', async () => {
    const h = await liveHarness();
    try {
      h.mock.addKey(KEY);
      const user = h.user();
      const snapshot = (): string => {
        const tables = h.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'live_%' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((t) => t.name);
        return createHash('sha256').update(tables.map((t) => `${t}:${JSON.stringify(h.db.all(`SELECT * FROM "${t}"`))}`).join('\n')).digest('hex');
      };
      const before = snapshot();
      await h.live.apiKeys.link(user, KEY);
      const { order } = await h.live.orders.place(user, { idempotencyKey: 'idem-guard-001', category: 'spot', symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', qty: '0.001', price: '50000', timeInForce: 'GTC' });
      h.mock.fill(order.orderLinkId, '0.0005', '50000');
      await h.live.orders.reconcile();
      await h.live.orders.cancel(user, order.orderId);
      await h.live.orders.balances(user);
      assert.ok(Number(h.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM live_order_events')?.n) >= 4);
      assert.equal(snapshot(), before);
    } finally {
      await h.close();
    }
  });
});

describe('Guard 4b: DEMO trading leaves every live_* table empty', () => {
  let bybit: FakeBybitServer;
  let stack: Stack;
  before(async () => {
    bybit = new FakeBybitServer({ deltaIntervalMs: 100 });
    stack = await startStack(await bybit.start());
    await waitLive(stack);
  });
  after(async () => {
    await stack.app.stop();
    await bybit.stop();
  });

  it('a DEMO market order and a DEMO limit order write nothing LIVE', async () => {
    const user = await register(stack);
    const market = await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: 'guard-demo-0001', side: 'BUY', type: 'MARKET', quantity: '0.01' }, user.auth));
    assert.equal(market.status, 201, JSON.stringify(market.body));
    const limit = await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: 'guard-demo-0002', side: 'BUY', type: 'LIMIT', quantity: '0.01', limitPrice: '59000' }, user.auth));
    assert.equal(limit.status, 201, JSON.stringify(limit.body));
    const liveTables = stack.app.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'live_%'").map((t) => t.name);
    assert.ok(liveTables.length >= 9);
    for (const t of liveTables) assert.equal(Number(stack.app.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM "${t}"`)?.n), 0, t);
  });
});
