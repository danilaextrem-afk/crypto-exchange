/**
 * Final release — dynamic security sweep (DAST) against our OWN server, started in-process on
 * 127.0.0.1 with a fake market feed. Nothing here touches a third-party or production system.
 *
 * What it checks, systematically and not route by route by hand:
 *  1. every route marked 🔒 in docs/API.md refuses an anonymous request (401/404, never 2xx/5xx);
 *  2. every admin route refuses an ordinary signed-in user;
 *  3. IDOR: a second user can not read, change or delete the first user's objects by id;
 *  4. injection and malformed input (SQL fragments, path traversal, broken JSON, oversized bodies,
 *     odd methods) never produce a 5xx, a stack trace or a database error text;
 *  5. security headers are present and CORS does not reflect a foreign origin;
 *  6. the login is throttled.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import type { Stack, TestUser } from './e2e-support.ts';
import { http, json, jsonPost, register, startStack } from './e2e-support.ts';

const doc = readFileSync(new URL('../docs/API.md', import.meta.url), 'utf8');
const ROUTES = [...doc.matchAll(/^### `([A-Z]+) (\/[^`]+)`(.*)$/gm)].map((m) => ({ method: m[1] as string, path: m[2] as string, locked: (m[3] as string).includes('🔒') }));
const ID = '00000000-0000-4000-8000-000000000000';
const concrete = (path: string) => path.replace(/\{[^}]+\}/g, ID);
const LEAK = /stack|at [\w.]+ \(|node:internal|SQLITE|sqlite|syntax error|no such (table|column)|\.ts:\d+/;

let bybit: FakeBybitServer;
let stack: Stack;
let alice: TestUser;
let mallory: TestUser;

before(async () => {
  bybit = new FakeBybitServer({ deltaIntervalMs: 100 });
  stack = await startStack(await bybit.start());
  alice = await register(stack);
  mallory = await register(stack);
});

after(async () => {
  await stack.app.stop();
  await bybit.stop();
});

async function raw(path: string, init: RequestInit = {}): Promise<{ status: number; text: string; headers: Headers }> {
  const res = await fetch(stack.base + path, init);
  return { status: res.status, text: await res.text(), headers: res.headers };
}

function body(method: string): RequestInit {
  return method === 'GET' || method === 'HEAD' ? { method } : { method, headers: { 'content-type': 'application/json' }, body: '{}' };
}

describe('DAST: authentication on every protected route', () => {
  it('found the documented routes', () => {
    assert.ok(ROUTES.length >= 80, `routes parsed: ${ROUTES.length}`);
    assert.ok(ROUTES.filter((r) => r.locked).length >= 60);
  });

  it('every 🔒 route refuses an anonymous request', async () => {
    const bad: string[] = [];
    for (const r of ROUTES.filter((x) => x.locked)) {
      const res = await raw(concrete(r.path), body(r.method));
      if (![401, 403, 404].includes(res.status)) bad.push(`${r.method} ${r.path} → ${res.status}`);
    }
    assert.deepEqual(bad, []);
  });

  it('a forged, expired-looking or malformed token is refused', async () => {
    for (const token of ['x', `${alice.token}x`, alice.token.slice(0, -2), 'Bearer', "' OR 1=1 --", 'a'.repeat(5000)]) {
      const res = await raw('/v1/me', { headers: { authorization: `Bearer ${token}` } });
      assert.equal(res.status, 401, token.slice(0, 20));
    }
  });

  it('every admin route refuses an ordinary user (and does not reveal that it exists)', async () => {
    const bad: string[] = [];
    for (const r of ROUTES.filter((x) => x.path.startsWith('/v1/admin') || x.path.startsWith('/v1/ops'))) {
      const res = await raw(concrete(r.path), { ...body(r.method), headers: { ...(body(r.method).headers ?? {}), ...mallory.auth } });
      if (res.status < 400 || res.status >= 500) bad.push(`${r.method} ${r.path} → ${res.status}`);
    }
    assert.deepEqual(bad, []);
  });
});

describe('DAST: IDOR — objects of one user are invisible to another', () => {
  it('orders, alerts, watchlist, sessions and AI conversations', async () => {
    // Alice's objects.
    const order = await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: 'dast-0001', symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', quantity: '0.001', limitPrice: '31000' }, alice.auth));
    assert.ok([200, 201].includes(order.status), JSON.stringify(order.body));
    const orderId = order.body.data.order.orderId as string;
    const alert = await http(stack, '/v1/alerts', jsonPost({ coinId: 'bitcoin', symbol: 'btc', name: 'Bitcoin', condition: 'above', targetPrice: '100000' }, alice.auth));
    assert.equal(alert.status, 201, JSON.stringify(alert.body));
    const alertId = alert.body.data.alert.id as string;
    const sessions = await http(stack, '/v1/me/sessions', { headers: alice.auth });
    const sessionId = sessions.body.data.sessions[0].id as string;
    const conv = await http(stack, '/v1/ai/conversations', jsonPost({ product: 'assistant' }, alice.auth));
    assert.equal(conv.status, 201);
    const convId: string | null = conv.body.data.conversation.id as string;

    const attempts: Array<[string, RequestInit]> = [
      [`/v1/demo/orders/${orderId}`, { headers: mallory.auth }],
      [`/v1/demo/orders/${orderId}/cancel`, jsonPost({}, mallory.auth)],
      [`/v1/alerts/${alertId}`, json('PATCH', { targetPrice: '1' }, mallory.auth)],
      [`/v1/alerts/${alertId}`, json('DELETE', {}, mallory.auth)],
      [`/v1/me/sessions/${sessionId}`, json('DELETE', {}, mallory.auth)],
    ];
    if (convId !== null) {
      attempts.push([`/v1/ai/conversations/${convId}`, { headers: mallory.auth }]);
      attempts.push([`/v1/ai/conversations/${convId}`, json('DELETE', {}, mallory.auth)]);
      attempts.push([`/v1/ai/conversations/${convId}/messages`, jsonPost({ text: 'hello' }, mallory.auth)]);
    }
    for (const [path, init] of attempts) {
      const res = await raw(path, init);
      assert.ok([403, 404].includes(res.status), `${init.method ?? 'GET'} ${path} as another user → ${res.status}`);
    }
    // Nothing changed for Alice.
    const mine = await http(stack, `/v1/demo/orders/${orderId}`, { headers: alice.auth });
    assert.equal(mine.status, 200);
    assert.equal(mine.body.data.order.open, true, 'order was not cancelled by another user');
    assert.equal((await http(stack, '/v1/alerts', { headers: alice.auth })).body.data.alerts.length, 1);
    assert.equal((await http(stack, '/v1/me', { headers: alice.auth })).status, 200, 'session still valid');
    // Lists are per user.
    assert.equal((await http(stack, '/v1/alerts', { headers: mallory.auth })).body.data.alerts.length, 0);
    const theirOrders = await http(stack, '/v1/demo/orders', { headers: mallory.auth });
    assert.ok(!JSON.stringify(theirOrders.body).includes(orderId));
  });
});

describe('DAST: injection and malformed input', () => {
  const payloads = ["' OR '1'='1", '1; DROP TABLE users; --', '"><script>alert(1)</script>', '../../../../etc/passwd', '%00', '${7*7}', '{{7*7}}', '\u0000', 'a'.repeat(10_000)];

  it('query strings: no 5xx, no stack trace, no database text', async () => {
    const bad: string[] = [];
    const targets = ['/v1/market/coins?q=', '/v1/market/candles?symbol=', '/v1/support/articles?q=', '/v1/demo/orders?symbol=', '/v1/market/liquidity?symbol='];
    for (const t of targets) {
      for (const p of payloads) {
        const res = await raw(t + encodeURIComponent(p), { headers: alice.auth });
        if (res.status >= 500 || LEAK.test(res.text)) bad.push(`${t}… → ${res.status} ${res.text.slice(0, 80)}`);
      }
    }
    assert.deepEqual(bad, []);
  });

  it('JSON bodies with hostile values on every writable route', async () => {
    // A throw-away user: the sweep also hits logout, «sign out everywhere» and account deletion.
    const victim = await register(stack);
    const bad: string[] = [];
    for (const r of ROUTES.filter((x) => x.method !== 'GET' && !x.path.startsWith('/v1/admin'))) {
      for (const p of payloads.slice(0, 6)) {
        const hostile = { email: p, password: p, symbol: p, side: p, quantity: p, price: p, text: p, message: p, coinId: p, product: p, code: p, targetPrice: p, id: p };
        const res = await raw(concrete(r.path), { method: r.method, body: JSON.stringify(hostile), headers: { 'content-type': 'application/json', ...victim.auth } });
        if (res.status >= 500 || LEAK.test(res.text)) bad.push(`${r.method} ${r.path} → ${res.status} ${res.text.slice(0, 80)}`);
      }
    }
    assert.deepEqual(bad, []);
  });

  it('broken JSON, wrong content type, oversized body, prototype pollution', async () => {
    const post = (b: string, type = 'application/json') => raw('/v1/demo/orders', { method: 'POST', headers: { 'content-type': type, ...alice.auth }, body: b });
    for (const b of ['{', '[]', 'null', '"x"', '{"a":', '\u0000']) {
      const res = await post(b);
      assert.ok(res.status >= 400 && res.status < 500, `${JSON.stringify(b)} → ${res.status}`);
    }
    assert.ok((await post('{}', 'text/plain')).status < 500);
    // The server answers 413 and closes the connection while the client may still be sending:
    // either the 413 arrives or the socket is closed under the sender — never a 2xx.
    const big = await post(JSON.stringify({ pad: 'x'.repeat(3_000_000) })).then((r) => r.status, () => 'closed');
    assert.ok(big === 413 || big === 'closed', `oversized → ${big}`);
    await post('{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}');
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  });

  it('path traversal and odd methods', async () => {
    for (const p of ['/..%2f..%2fetc%2fpasswd', '/v1/../../etc/passwd', '/%2e%2e/%2e%2e/etc/passwd', '/v1/support/articles/..%2f..%2fpackage.json']) {
      const res = await raw(p);
      assert.ok(res.status === 404 || res.status === 400, `${p} → ${res.status}`);
      assert.ok(!res.text.includes('root:') && !res.text.includes('"dependencies"'), p);
    }
    // (fetch itself refuses TRACE/CONNECT.)
    for (const m of ['PUT', 'PROPFIND']) {
      const res = await raw('/v1/me', { method: m, headers: alice.auth });
      assert.equal(res.status, 405, m);
    }
    // A method unknown to HTTP is refused by Node's parser itself: the connection is closed.
    const odd = await raw('/v1/me', { method: 'FOO', headers: alice.auth }).then((r) => r.status, () => 'closed');
    assert.ok(odd === 'closed' || (typeof odd === 'number' && odd >= 400 && odd < 500), `FOO → ${odd}`);
  });
});

describe('DAST: headers, CORS, throttling', () => {
  it('security headers on API responses', async () => {
    const res = await raw('/v1/config');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.ok(res.headers.get('content-security-policy')?.includes("default-src 'none'"));
    assert.equal(res.headers.get('x-powered-by'), null);
  });

  it('a foreign origin is not reflected; credentials are never allowed cross-origin', async () => {
    const res = await raw('/v1/me', { headers: { origin: 'https://evil.example', ...alice.auth } });
    assert.equal(res.headers.get('access-control-allow-origin'), null);
    assert.notEqual(res.headers.get('access-control-allow-credentials'), 'true');
    const pre = await raw('/v1/demo/orders', { method: 'OPTIONS', headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } });
    assert.equal(pre.headers.get('access-control-allow-origin'), null);
  });

  it('repeated wrong passwords are throttled', async () => {
    let limited = false;
    for (let i = 0; i < 30 && !limited; i += 1) {
      const res = await raw('/v1/auth/login', json('POST', { email: alice.email, password: `wrong-${i}-pass` }));
      if (res.status === 429) limited = true;
      else assert.equal(res.status, 401);
    }
    assert.ok(limited, 'login was never throttled');
    // The error does not tell whether the address exists.
    const unknown = await raw('/v1/auth/login', json('POST', { email: 'nobody-here@example.com', password: 'wrong-pass-1' }));
    assert.ok([401, 429].includes(unknown.status));
  });
});
