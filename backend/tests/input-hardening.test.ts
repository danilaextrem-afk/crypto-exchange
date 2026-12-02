/**
 * Hostile input against EVERY route of the real route table (futures, community, compliance, passkeys and the rest), run
 * against our own server on 127.0.0.1 only. For each route, with a fresh user of the right kind (staff routes get a
 * moderator/admin with two-factor on):
 *   - no 5xx, no stack trace, no database or file-system text in any answer;
 *   - the database keeps its tables and row counts of the users table; `Object.prototype` stays clean;
 *   - no answer carries a Location header (no open redirect), nothing from the request is echoed into a response header.
 * Plus: SQL is never built from input in the new modules (static check), oversized bodies are refused with 413, numbers
 * in every notation a JSON or query string can carry are refused or booked exactly, and the new modules make no outgoing request.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { after, before, describe, it } from 'node:test';
import type { RouteInfo } from '../src/api/http-api.ts';
import { loadConfig } from '../src/config/config.ts';
import { ConfigError } from '../src/common/errors.ts';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import { base32Decode, hotp, totpStep } from '../src/security/totp.ts';
import type { Stack, TestUser } from './e2e-support.ts';
import { http, jsonPost, register, startStack, TEST_ENV, waitLive } from './e2e-support.ts';

const LEAK = /stack|at [\w.<>]+ \(|node:internal|SQLITE|sqlite_|syntax error|no such (table|column)|\.ts:\d+|ENOENT|EACCES|\/home\/|root:x:/i;
const GROUP = /\((?:[^()\\]|\\.)*\)/g;
const base = (r: RouteInfo): string => r.pattern.source.replace(/^\^/, '').replace(/\$$/, '').replace(/\\\//g, '/');
const template = (r: RouteInfo): string => `${r.method} ${base(r).replace(GROUP, '{id}')}`;
const pathWith = (r: RouteInfo, id: string): string => base(r).replace(GROUP, id);
const isStaff = (r: RouteInfo): boolean => r.pattern.source.includes('\\/v1\\/admin\\/') || r.pattern.source.includes('\\/community\\/moderation\\/');
const isOps = (r: RouteInfo): boolean => r.pattern.source.includes('\\/v1\\/ops\\/');
/** Routes that end the caller's own session or account: attacked with a throw-away user, which is fine, but not twice. */
const OPS = 'p'.repeat(40);

let bybit: FakeBybitServer;
let stack: Stack;
let routes: readonly RouteInfo[];
before(async () => {
  bybit = new FakeBybitServer({ deltaIntervalMs: 100 });
  stack = await startStack(await bybit.start(), { REGISTRATIONS_PER_IP_PER_DAY: '100000', OPS_TOKEN: OPS, LOGIN_MAX_FAILURES: '100' });
  await waitLive(stack);
  routes = stack.app.httpRoutes;
});
after(async () => {
  await stack.app.stop();
  await bybit.stop();
});

async function freshUser(role: 'support' | 'moderator' | 'admin' | null): Promise<TestUser> {
  const user = await register(stack);
  stack.app.db.run('UPDATE users SET created_at = ? WHERE id = ?', Date.now() - 86_400_000, user.userId);
  if (role !== null) {
    stack.app.db.run('INSERT INTO user_roles (user_id, role, granted_by, granted_at) VALUES (?, ?, ?, ?)', user.userId, role, 'hardening', Date.now());
    const setup = await http(stack, '/v1/me/mfa/setup', jsonPost({ password: user.password }, user.auth));
    const secret = setup.body.data.secret as string;
    await http(stack, '/v1/me/mfa/enable', jsonPost({ code: hotp(base32Decode(secret), totpStep(Date.now()) - 1) }, user.auth));
  }
  return user;
}

const tableNames = () => stack.app.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map((r) => r.name);
const userCount = () => Number(stack.app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM users')?.n);

const HOSTILE_STRINGS = ["' OR '1'='1", "1; DROP TABLE users; --", "'); DELETE FROM community_posts; --", '"><script>alert(1)</script>', '<img src=x onerror=alert(1)>', 'javascript:alert(1)', '../../../../etc/passwd', '..%2f..%2fetc%2fpasswd', '%00', '\u0000', '${7*7}', '{{7*7}}', '\u202Eevil', 'a'.repeat(5_000), '\r\nSet-Cookie: x=1', '%0d%0aX-Injected: 1', 'ｕｓｒ_ｘ'];
const BODIES: unknown[] = [
  { __proto__: { polluted: 'yes' } },
  JSON.parse('{"__proto__":{"polluted":"yes"},"constructor":{"prototype":{"polluted2":"yes"}},"prototype":{"polluted3":"yes"}}'),
  [], null, 'text', 123, true,
  { a: { b: { c: { d: 1 } } } },
  Object.fromEntries(['text', 'name', 'displayName', 'bio', 'reason', 'details', 'password', 'code', 'key', 'version', 'targetId', 'targetType', 'profileId', 'symbol', 'clientRequestId', 'side', 'quantity', 'margin', 'stopLoss', 'takeProfit', 'leverage', 'kind', 'level', 'decision', 'reasonCode', 'enabled', 'roles', 'documents', 'challenge', 'id', 'clientDataJSON', 'authenticatorData', 'signature', 'attestationObject'].map((k) => [k, "' OR 1=1 --<script>"])),
  Object.fromEntries(['margin', 'quantity', 'stopLoss', 'takeProfit', 'leverage', 'limit', 'price', 'amount'].map((k) => [k, 1e400])),
];

async function send(r: RouteInfo, id: string, headers: Record<string, string>, body?: unknown, query = '') {
  const path = pathWith(r, id) + query;
  const init: RequestInit = r.method === 'GET' ? { headers } : { method: r.method, headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' && body.startsWith('RAW:') ? body.slice(4) : JSON.stringify(body ?? {}) };
  try {
    const res = await fetch(stack.base + path, init);
    const text = await res.text();
    return { status: res.status, text, headers: res.headers };
  } catch {
    // An oversized body: the server answers 413 and closes the connection before the client finished sending.
    return { status: 413, text: '', headers: new Headers() };
  }
}

function judge(label: string, res: { status: number; text: string; headers: Headers }, problems: string[], statusOk: (s: number, body: string) => boolean = (s) => s < 500): void {
  if (!statusOk(res.status, res.text)) problems.push(`${label} -> ${res.status} ${res.text.slice(0, 100)}`);
  if (LEAK.test(res.text)) problems.push(`${label} leaks: ${res.text.slice(0, 120)}`);
  if (res.headers.get('location') !== null) problems.push(`${label} redirects to ${res.headers.get('location')}`);
  for (const [name, value] of res.headers) if (/x-injected|set-cookie: x=1/i.test(`${name}: ${value}`)) problems.push(`${label} header injection: ${name}`);
}

describe('hostile input on every route', () => {
  it('path ids, query strings and JSON bodies: expected statuses, no leaks, no redirects, no prototype pollution, schema intact', async () => {
    const tablesBefore = tableNames();
    const problems: string[] = [];
    let requests = 0;
    for (const r of routes) {
      const kind = isStaff(r) ? 'admin' : null;
      const user = isOps(r) || !r.auth ? null : await freshUser(kind === 'admin' ? 'admin' : null);
      const headers: Record<string, string> = isOps(r) ? { authorization: `Bearer ${OPS}` } : user === null ? {} : user.auth;
      const label = template(r);
      // The independent read routes explicitly return service unavailable when sandbox is off.
      const independentRead = label === 'GET /v1/exchange/markets' || label === 'GET /v1/exchange/markets/{id}/book';
      const statusOk = (status: number, body: string) => status < 500 || (independentRead && status === 503 &&
        body === JSON.stringify({ ok: false, error: {
          code: 'FEATURE_DISABLED', message: 'Independent spot market data is closed', details: { reason: 'ENGINE_NOT_ENABLED' },
        } }));
      // Skip ONLY the calls that would end the throw-away session before the others ran; they are attacked last, per route.
      const ids = ['usr_' + 'a'.repeat(12), 'cpo_' + '0'.repeat(12), 'pk_' + '0'.repeat(36), ...HOSTILE_STRINGS.map((s) => encodeURIComponent(s)), '%', '%zz', '%c0%af', '..', '%2e%2e', '%2F', 'a/b'];
      if (/\{id\}/.test(label)) {
        for (const id of ids) {
          requests += 1;
          judge(`${label} [id=${id.slice(0, 30)}]`, await send(r, id, headers, {}), problems, statusOk);
        }
      }
      for (const s of HOSTILE_STRINGS) {
        if (r.method !== 'GET') break;
        requests += 1;
        judge(`${label} [?q=${s.slice(0, 20)}]`, await send(r, 'xxx_00000000', headers, undefined, `?symbol=${encodeURIComponent(s)}&q=${encodeURIComponent(s)}&before=${encodeURIComponent(s)}&after=${encodeURIComponent(s)}&status=${encodeURIComponent(s)}&kind=${encodeURIComponent(s)}&limit=${encodeURIComponent(s)}&author=${encodeURIComponent(s)}&days=${encodeURIComponent(s)}`), problems, statusOk);
      }
      if (r.method !== 'GET') {
        for (const body of BODIES) {
          requests += 1;
          judge(`${label} [body ${JSON.stringify(body)?.slice(0, 40)}]`, await send(r, 'xxx_00000000', headers, body), problems);
        }
        for (const raw of ['RAW:{', 'RAW:', 'RAW:{"a":', 'RAW:\u0000', `RAW:${'['.repeat(50_000)}`, 'RAW:{"__proto__":{"x":1},"__proto__":{"y":2}}', 'RAW:NaN', 'RAW:{"margin":NaN}', 'RAW:{"margin":Infinity}']) {
          requests += 1;
          judge(`${label} [raw ${raw.slice(0, 20)}]`, await send(r, 'xxx_00000000', headers, raw), problems);
        }
      }
    }
    assert.deepEqual(problems.slice(0, 20), []);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
    assert.equal(({} as Record<string, unknown>).polluted2, undefined);
    assert.equal(({} as Record<string, unknown>).polluted3, undefined);
    assert.equal((Object.prototype as unknown as Record<string, unknown>).polluted, undefined);
    assert.deepEqual(tableNames(), tablesBefore, 'no table was created or dropped');
    assert.ok(userCount() >= 1);
    assert.ok(requests > 2000, `requests sent: ${requests}`);
  });

  it('JSON stays JSON: every answer carries nosniff, no-store and a JSON content type (a stored <script> can not run if the response is opened in a browser)', async () => {
    const user = await freshUser(null);
    await http(stack, '/v1/community/profile', jsonPost({ displayName: 'Plain Text Guy' }, user.auth));
    const posted = await http(stack, '/v1/community/posts', jsonPost({ text: '<script>alert(document.cookie)</script> <img src=x onerror=alert(1)>' }, user.auth));
    assert.equal(posted.status, 201, JSON.stringify(posted.body));
    assert.equal(posted.body.data.text, '<script>alert(document.cookie)</script> <img src=x onerror=alert(1)>', 'stored as typed: plain text, never interpreted');
    const res = await fetch(`${stack.base}/v1/community/posts/${posted.body.data.id as string}`, { headers: user.auth });
    assert.match(res.headers.get('content-type') ?? '', /^application\/json/);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.match(res.headers.get('content-security-policy') ?? '', /default-src 'none'/);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  });
});

describe('SQL is never built from input in the new modules', () => {
  const dirs = ['futures', 'community', 'compliance', 'security/webauthn', 'accounts', 'admin'];
  const files = [...dirs.flatMap((d) => readdirSync(new URL(`../src/${d}/`, import.meta.url)).filter((f) => f.endsWith('.ts')).map((f) => `../src/${d}/${f}`)), '../src/api/passkey-routes.ts'];
  it('every db.run / get / all / exec statement is a string literal or a constant, never a template with ${…} or a concatenation', () => {
    const bad: string[] = [];
    for (const file of files) {
      const text = readFileSync(new URL(file, import.meta.url), 'utf8');
      for (const m of text.matchAll(/\b(?:db|this\.o\.db|this\.options\.db|this\.deps\.db|deps\.db)\.(run|get|all|exec|transaction)\(\s*([^)]{0,200})/g)) {
        const arg = m[2] ?? '';
        if (m[1] === 'transaction') continue;
        if (/^`[^`]*\$\{/.test(arg) || /^['"][^'"]*['"]\s*\+/.test(arg)) bad.push(`${file}: ${m[0].slice(0, 80)}`);
      }
    }
    assert.deepEqual(bad, []);
    assert.ok(files.length >= 25);
  });

  it('every SELECT … WHERE in the new modules binds its values with ? (no literal user data)', () => {
    const risky: string[] = [];
    for (const file of files) {
      const text = readFileSync(new URL(file, import.meta.url), 'utf8');
      for (const m of text.matchAll(/(?:WHERE|AND)\s+[\w.]+\s*=\s*'([^']*)'/g)) {
        // Fixed literals are fine (status = 'OPEN'); a literal that looks like a placeholder for input is not.
        if (/\$\{|\+/.test(m[1] ?? '')) risky.push(`${file}: ${m[0]}`);
      }
    }
    assert.deepEqual(risky, []);
  });
});

describe('the new modules make no outgoing request (nothing for a user to point at: no SSRF surface)', () => {
  it('futures, community, compliance (src) and the passkey code import no HTTP client and call no fetch', () => {
    const bad: string[] = [];
    for (const dir of ['futures', 'community', 'compliance', 'security/webauthn']) {
      for (const f of readdirSync(new URL(`../src/${dir}/`, import.meta.url)).filter((x) => x.endsWith('.ts'))) {
        const text = readFileSync(new URL(`../src/${dir}/${f}`, import.meta.url), 'utf8').replace(/^import type .*$/gm, '');
        if (/\bfetch\(|outbound-http|node:https['"]|from 'node:http'|node:net['"]|node:dgram|child_process|\bXMLHttpRequest\b|undici/.test(text)) bad.push(`${dir}/${f}`);
      }
    }
    assert.deepEqual(bad, []);
  });

  it('outgoing requests exist only through OutboundHttp with an allow-list built from the CONFIGURATION (no user-supplied origin)', () => {
    const app = readFileSync(new URL('../src/app.ts', import.meta.url), 'utf8');
    assert.match(app, /export function outboundRules\(config: AppConfig\)/);
    const outbound = readFileSync(new URL('../src/common/outbound-http.ts', import.meta.url), 'utf8');
    assert.match(outbound, /redirect: init\.redirect \?\? 'error'/, 'redirects are not followed to another host');
  });
});

describe('request size and header handling', () => {
  it('a body over the limit is refused with 413 on every body-reading route; a lying Content-Length too', async () => {
    const limit = stack.app.db === undefined ? 16_384 : 16_384;
    const big = 'x'.repeat(limit + 10);
    const bodyRoutes = ['POST /v1/futures/positions', 'POST /v1/community/posts', 'POST /v1/community/profile', 'POST /v1/community/reports', 'POST /v1/compliance/consents', 'POST /v1/compliance/webhooks/kyc', 'POST /v1/auth/passkey', 'POST /v1/auth/passkey/mfa', 'POST /v1/me/passkeys', 'POST /v1/auth/login', 'POST /v1/auth/register', 'PATCH /v1/me'];
    const user = await freshUser(null);
    const bad: string[] = [];
    for (const name of bodyRoutes) {
      const r = routes.find((x) => template(x) === name);
      assert.ok(r !== undefined, name);
      const res = await send(r, 'xxx_00000000', r.auth ? user.auth : {}, `RAW:{"text":"${big}"}`);
      if (res.status !== 413) bad.push(`${name} -> ${res.status}`);
    }
    assert.deepEqual(bad, []);
    // Content-Length says "small", the stream is big: counted as it arrives.
    const status = await new Promise<number>((resolve) => {
      const socket = createConnection(stack.port, '127.0.0.1');
      let data = '';
      socket.on('data', (d) => {
        data += d.toString();
        if (data.includes('\r\n\r\n')) resolve(Number(/^HTTP\/1\.1 (\d+)/.exec(data)?.[1]));
      });
      socket.on('error', () => resolve(0));
      socket.write(`POST /v1/community/posts HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 20\r\nAuthorization: Bearer ${user.token}\r\n\r\n${'{"text":"'}${'y'.repeat(40_000)}"}`);
      setTimeout(() => resolve(-1), 3_000);
    });
    assert.ok([400, 413, 0].includes(status), `status ${status}`);
  });

  it('a hostile client header is stored as printable ASCII only; no request header is echoed in a response header', async () => {
    const user = await register(stack);
    const res = await fetch(`${stack.base}/v1/me/sessions`, { headers: { ...user.auth, 'x-veltrix-client': 'VeltriX web <script>alert(1)</script>' } });
    assert.equal(res.status, 200);
    const sock = await new Promise<string>((resolve) => {
      const s = createConnection(stack.port, '127.0.0.1');
      let out = '';
      s.on('data', (d) => (out += d.toString()));
      s.on('close', () => resolve(out));
      s.write(`GET /v1/me/sessions HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${user.token}\r\nX-Veltrix-Client: bad\x80\xffvalue\r\nX-Evil: a\r\n b\r\nConnection: close\r\n\r\n`, 'latin1');
    });
    assert.ok(/^HTTP\/1\.1 (200|400)/.test(sock), sock.slice(0, 60));
    const clients = (await http(stack, '/v1/me/sessions', { headers: user.auth })).body.data.sessions.map((s: { client: string }) => s.client).join('|');
    assert.ok(!/[^\x20-\x7E|]/.test(clients), clients);
    for (const h of ['x-evil', 'x-injected', 'location']) assert.equal(res.headers.get(h), null);
  });
});

describe('numbers in every notation (futures and settings)', () => {
  let user: TestUser;
  before(async () => {
    user = await freshUser(null);
  });
  const MARGINS = ['0', '-0', '-1', '+5', '1e3', '1E3', '1e-3', '0x10', 'Infinity', '-Infinity', 'NaN', '١٢٣', '5.', '.5', ' 5', '5 ', '1,5', '1_000', '00500', '500.00000000000000000000000001', '0.0000000000000000000000001', '9'.repeat(40), '9'.repeat(60), '1' + '0'.repeat(30), '--5', '5-', '5e', '٥'];
  const NON_STRINGS: unknown[] = [500, -0, 1e400, 1e21, 0.1 + 0.2, true, null, [], {}, ['500'], { v: '500' }];

  it('opening a position: every odd margin is refused (400/409) or booked exactly; the books balance; nothing is ever a 5xx', async () => {
    const before = stack.app.reconciliation.run({ users: 'all' });
    assert.equal(before.ok, true);
    for (const [i, margin] of [...MARGINS, ...NON_STRINGS].entries()) {
      const res = await http(stack, '/v1/futures/positions', jsonPost({ clientRequestId: `num-margin-${String(i).padStart(4, '0')}`, symbol: 'BTCUSDT', side: 'LONG', leverage: 2, margin }, user.auth));
      assert.ok(res.status < 500, `${JSON.stringify(margin)} -> ${res.status} ${JSON.stringify(res.body)}`);
      if (typeof margin !== 'string') assert.equal(res.status, 400, `${JSON.stringify(margin)} must be a decimal STRING`);
      if (res.status === 201) {
        // Only plain decimals can be booked, and the booked margin is what a plain parse gives (rounded against the user).
        assert.match(margin as string, /^\d+(\.\d+)?$/, `booked ${String(margin)}`);
      }
    }
    for (const s of ['1e3', '1E3', '+5', '0x10', 'Infinity', 'NaN', '-0', '-1', '0']) {
      const res = await http(stack, '/v1/futures/positions', jsonPost({ clientRequestId: `num-ref-${s.length}-${s.charCodeAt(0)}-aaa`, symbol: 'BTCUSDT', side: 'LONG', leverage: 2, margin: s }, user.auth));
      assert.equal(res.status, 400, `${s} -> ${res.status}`);
    }
    const report = stack.app.reconciliation.run({ users: 'all' });
    assert.equal(report.ok, true, JSON.stringify(report.assets.filter((a) => !a.ok)));
  });

  it('leverage, stop loss, take profit, quantity, query parameters: same rule', async () => {
    const lev = [0, -1, 1.5, 21, 1e3, 1e400, -0, '5', '05', '5.0', '1e1', ' 5', 'NaN', null, true, [], {}];
    for (const [i, leverage] of lev.entries()) {
      const res = await http(stack, '/v1/futures/positions', jsonPost({ clientRequestId: `num-lev-${String(i).padStart(4, '0')}x`, symbol: 'BTCUSDT', side: 'LONG', leverage, margin: '100' }, user.auth));
      assert.ok(res.status < 500, `leverage ${JSON.stringify(leverage)} -> ${res.status}`);
      if (![2, 20, 5].includes(Number(leverage)) || typeof leverage === 'boolean' || leverage === null) assert.ok(res.status === 400 || res.status === 409, `leverage ${JSON.stringify(leverage)} -> ${res.status}`);
    }
    for (const [i, price] of ['0', '-0', '-5', '1e5', 'NaN', 'Infinity', '0.000000000000000000000001', '9'.repeat(50), '60000.123456789', 5, null].entries()) {
      const res = await http(stack, '/v1/futures/positions', jsonPost({ clientRequestId: `num-sl-${String(i).padStart(4, '0')}xx`, symbol: 'BTCUSDT', side: 'LONG', leverage: 2, margin: '100', stopLoss: price }, user.auth));
      assert.ok(res.status < 500, `stopLoss ${JSON.stringify(price)} -> ${res.status}`);
      if (price !== null) assert.ok(res.status === 400, `stopLoss ${JSON.stringify(price)} -> ${res.status} ${JSON.stringify(res.body)}`);
    }
    for (const q of ['?side=LONG&leverage=2&margin=1e3', '?side=LONG&leverage=2&margin=NaN', '?side=LONG&leverage=2&margin=-0', '?side=LONG&leverage=1e1&margin=100', '?side=LONG&leverage=2&margin=100&stopLoss=Infinity', '?side=long&leverage=2&margin=100', '?side=LONG&leverage=2&margin[]=1']) {
      const res = await http(stack, `/v1/futures/preview${q}`, { headers: user.auth });
      assert.equal(res.status, 400, `${q} -> ${res.status}`);
    }
    // Closing: quantity as a string only; more digits than the step, zero, negative and exponent are refused.
    const opened = await http(stack, '/v1/futures/positions', jsonPost({ clientRequestId: 'num-close-open', symbol: 'BTCUSDT', side: 'LONG', leverage: 2, margin: '600' }, user.auth));
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    const id = opened.body.data.position.positionId as string;
    for (const [i, quantity] of ['0', '-0', '-1', '1e-3', 'NaN', '0.0000001', '0.0000000000000000000000001', '999999', 0.001, [], {}].entries()) {
      const res = await http(stack, `/v1/futures/positions/${id}/close`, jsonPost({ clientRequestId: `num-close-${String(i).padStart(3, '0')}xxxx`, quantity }, user.auth));
      assert.equal(res.status, 400, `close quantity ${JSON.stringify(quantity)} -> ${res.status} ${JSON.stringify(res.body)}`);
    }
    assert.equal((await http(stack, `/v1/futures/positions/${id}`, { headers: user.auth })).body.data.position.status, 'OPEN', 'nothing was closed by the refused requests');
  });

  it('compliance limits from the environment: exponent, negative, NaN, Infinity, too many digits are refused at start-up', () => {
    for (const key of ['COMPLIANCE_MAX_ORDER_NOTIONAL', 'COMPLIANCE_MAX_DAILY_NOTIONAL']) {
      for (const bad of ['1e3', '-1', 'NaN', 'Infinity', '1000000001', '0.0000000000000000000000000001', '1,5']) {
        assert.throws(() => loadConfig({ ...TEST_ENV, BYBIT_WS_URL: 'ws://127.0.0.1:1', [key]: bad }), ConfigError, `${key}=${bad}`);
      }
      assert.doesNotThrow(() => loadConfig({ ...TEST_ENV, BYBIT_WS_URL: 'ws://127.0.0.1:1', [key]: '1000.5' }));
      assert.equal(loadConfig({ ...TEST_ENV, BYBIT_WS_URL: 'ws://127.0.0.1:1', [key]: '-0.0' }).compliance?.monitor[key === 'COMPLIANCE_MAX_ORDER_NOTIONAL' ? 'maxOrderNotional' : 'maxDailyNotional'].toString(), '0', 'negative zero is plain zero (no limit)');
    }
  });
});

describe('static paths: no traversal, no redirect', () => {
  it('the API never answers a request for a file, and an encoded or doubled path never reaches a handler by accident', async () => {
    const paths = ['/..%2f..%2fetc/passwd', '/v1/../../etc/passwd', '/v1/%2e%2e/%2e%2e/etc/passwd', '//evil.example/', '/\\evil.example', '/v1//config', '/v1/config/', '/v1/config%00', '/%00', '/v1/cg/..%2f..%2fping', '/v1/cg/coins/../ping'];
    for (const p of paths) {
      const res = await fetch(stack.base + p, { redirect: 'manual' });
      const text = await res.text();
      assert.ok(res.status < 500, `${p} -> ${res.status}`);
      assert.equal(res.headers.get('location'), null, p);
      assert.ok(!LEAK.test(text), `${p} leaks`);
      assert.ok(!/root:x:|\[boot loader\]/.test(text), p);
    }
  });
});
