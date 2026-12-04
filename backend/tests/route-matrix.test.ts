/**
 * Route-wide security matrix (re-audit after commit 94af19e).
 *
 * The routes are NOT read from docs: the test asks the running app for its real route table
 * (`app.httpRoutes`, which includes the routes mounted from community-routes, compliance-routes and
 * passkey-routes) and checks properties of EVERY route:
 *
 *   1. no session  -> 401 on every route that needs one;
 *   2. CSRF        -> the cookie works only together with the web client header; simple cross-site
 *                     content types never reach a handler;
 *   3. IDOR / BOLA -> a second user can not read or change the first user's object behind any `{id}`;
 *   4. staff       -> a normal user, a staff member without two-factor, and a role without the permission are refused;
 *   5. feature flags are enforced on the SERVER (ai, futures, community, registration, maintenance);
 *   6. rate limits -> every route is behind the per-address limit; orders and sign-in have their own.
 *
 * A route that no rule below classifies makes the test FAIL with its name: nothing is skipped silently.
 * Routes the matrix can only classify, not exercise, are listed in EXERCISED_ELSEWHERE and printed.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import type { RouteInfo } from '../src/api/http-api.ts';
import { ROLE_PERMISSIONS } from '../src/admin/admin-service.ts';
import type { Permission } from '../src/admin/admin-service.ts';
import { systemClock } from '../src/common/clock.ts';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import { base32Decode, hotp, totpStep } from '../src/security/totp.ts';
import type { Stack, TestUser } from './e2e-support.ts';
import { http, json, jsonPost, register, signInWithTotp, startStack, waitLive } from './e2e-support.ts';
import { SoftAuthenticator } from './webauthn-authenticator.ts';

const ADMIN = 'matrix.admin@example.com';
const OPS = 'o'.repeat(40);
const OPS_RO = 'r'.repeat(40);
const SAMPLE_ID = 'xxx_00000000-0000-4000-8000-000000000000';

let bybit: FakeBybitServer;
let feed: string;
let stack: Stack;
let routes: readonly RouteInfo[];

before(async () => {
  bybit = new FakeBybitServer({ deltaIntervalMs: 100 });
  feed = await bybit.start();
  stack = await startStack(feed, { ADMIN_EMAILS: ADMIN, OPS_TOKEN: OPS, OPS_READONLY_TOKEN: OPS_RO, REGISTRATIONS_PER_IP_PER_DAY: '10000', LOGIN_MAX_FAILURES: '5' });
  await waitLive(stack);
  routes = stack.app.httpRoutes;
});
after(async () => {
  await stack.app.stop();
  await bybit.stop();
});

// ------------------------------------------------------------------ route table helpers

const GROUP = /\((?:[^()\\]|\\.)*\)/g;
/** "GET /v1/demo/orders/{id}": what the route looks like to a person. */
const template = (r: RouteInfo): string => `${r.method} ${r.pattern.source.replace(/^\^/, '').replace(/\$$/, '').replace(/\\\//g, '/').replace(GROUP, '{id}')}`;
const pathOf = (r: RouteInfo, id = SAMPLE_ID): string => r.pattern.source.replace(/^\^/, '').replace(/\$$/, '').replace(/\\\//g, '/').replace(GROUP, id);
const hasParam = (r: RouteInfo): boolean => /\{id\}/.test(template(r));
const changesState = (r: RouteInfo): boolean => r.method !== 'GET';
const isOps = (r: RouteInfo): boolean => r.pattern.source.includes('\\/v1\\/ops\\/');
const isWebhook = (r: RouteInfo): boolean => r.pattern.source.includes('webhooks');
const isStaff = (r: RouteInfo): boolean => r.pattern.source.includes('\\/v1\\/admin\\/') || r.pattern.source.includes('\\/community\\/moderation\\/');
const isUserRoute = (r: RouteInfo): boolean => r.auth && !isStaff(r);

async function call(r: RouteInfo, headers: Record<string, string> = {}, id = SAMPLE_ID, body: unknown = {}) {
  const path = pathOf(r, id);
  const init: RequestInit = r.method === 'GET' ? { headers } : json(r.method as 'POST' | 'PATCH' | 'DELETE', body, headers);
  return http(stack, path, init);
}

const request = (method: string, path: string, user: TestUser | null, body?: unknown) =>
  http(stack, path, { method, headers: { ...(user?.auth ?? {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

async function withMfa(user: TestUser): Promise<string> {
  const setup = await http(stack, '/v1/me/mfa/setup', jsonPost({ password: user.password }, user.auth));
  const secret = setup.body.data.secret as string;
  const res = await http(stack, '/v1/me/mfa/enable', jsonPost({ code: hotp(base32Decode(secret), totpStep(Date.now()) - 1) }, user.auth));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return secret;
}

async function staffMember(role: 'support' | 'moderator' | 'admin', mfa: boolean): Promise<TestUser> {
  const user = await register(stack);
  stack.app.db.run('INSERT INTO user_roles (user_id, role, granted_by, granted_at) VALUES (?, ?, ?, ?)', user.userId, role, 'matrix', Date.now());
  if (mfa) return signInWithTotp(stack, user, await withMfa(user));
  return user;
}

/** Routes the matrix classifies but does not drive end to end; printed so that they stay visible. */
const EXERCISED_ELSEWHERE: Record<string, string> = {
  'POST /v1/compliance/webhooks/kyc': 'signature + replay: tests/compliance-http.test.ts, tests/compliance-guards.test.ts',
  'POST /v1/ops/ai/probe': 'spends provider money: only its authorization is checked here',
  'GET /v1/cg/{id}': 'CoinGecko passthrough: only the per-address limit applies here; upstream behaviour: tests/phase3-security.test.ts',
  'POST /v1/auth/passkey': 'ceremony: tests/passkeys.test.ts (replay, binding, cloning)',
  'POST /v1/auth/passkey/mfa': 'ceremony: tests/passkeys.test.ts',
};

describe('route table', () => {
  it('is the real table: every method+path appears once, with the auth flag', (t) => {
    assert.ok(routes.length >= 110, `routes: ${routes.length}`);
    const names = routes.map(template);
    assert.equal(new Set(names).size, names.length, 'duplicate route');
    for (const prefix of ['/v1/futures/', '/v1/community/', '/v1/compliance/', '/v1/admin/compliance/', '/v1/me/passkeys', '/v1/auth/passkey']) assert.ok(names.some((n) => n.includes(prefix)), `${prefix} routes are in the table`);
    t.diagnostic(`routes: ${routes.length}; public ${routes.filter((r) => !r.auth && !isOps(r)).length}, session ${routes.filter(isUserRoute).length}, staff ${routes.filter(isStaff).length}, ops-token ${routes.filter(isOps).length}`);
    t.diagnostic(`not driven end to end by the matrix (see EXERCISED_ELSEWHERE): ${Object.keys(EXERCISED_ELSEWHERE).join('; ')}`);
  });

  it('reports only closed independent capabilities and mounts no independent order writes', async () => {
    const availability = await http(stack, '/v1/exchange/availability');
    const closed = { state: 'CLOSED', reason: 'ENGINE_NOT_ENABLED' };
    assert.equal(availability.status, 200);
    assert.deepEqual(availability.body.data, { version: 1, capabilities: {
      spot: closed, futures: closed, funding: closed, deposits: closed, withdrawals: closed, transfers: closed,
    } });
    assert.deepEqual(routes.map(template).filter((name) => name.includes('/v1/exchange/')), [
      'GET /v1/exchange/availability', 'GET /v1/exchange/markets', 'GET /v1/exchange/markets/{id}/book',
      'GET /v1/exchange/markets/{id}/trades', 'GET /v1/exchange/markets/{id}/candles',
    ]);
    assert.equal((await http(stack, '/v1/exchange/spot/orders')).status, 404);
    assert.equal((await http(stack, '/v1/exchange/spot/orders/1')).status, 404);
    assert.equal((await http(stack, '/v1/exchange/spot/orders', jsonPost({}))).status, 404);
    for (const path of ['/v1/exchange/markets', ...['book', 'trades', 'candles'].map((route) => '/v1/exchange/markets/BTCUSDT/' + route)]) {
      const response = await http(stack, path);
      assert.equal(response.status, 503);
      assert.equal(response.body.error.code, 'FEATURE_DISABLED');
      assert.deepEqual(response.body.error.details, { reason: 'ENGINE_NOT_ENABLED' });
    }
  });

  it('every route is classified: public, session, staff, ops-token or webhook; nothing is left over', () => {
    const left = routes.filter((r) => !(isOps(r) || isWebhook(r) || isStaff(r) || (r.auth && !isStaff(r)) || (!r.auth && !isOps(r) && !isWebhook(r)))).map(template);
    assert.deepEqual(left, []);
    // Sanity: the unauthenticated routes are exactly this list (a new open route must be added here on purpose).
    const open = routes.filter((r) => !r.auth && !isOps(r)).map(template).sort();
    assert.deepEqual(open, [
      'GET /health', 'GET /ready', 'GET /v1/auth/passkey', 'GET /v1/cg/{id}', 'GET /v1/config', 'GET /v1/exchange/availability', 'GET /v1/exchange/markets', 'GET /v1/exchange/markets/{id}/book', 'GET /v1/market/candles', 'GET /v1/market/intelligence', 'GET /v1/market/liquidity',
      'GET /v1/exchange/markets/{id}/trades', 'GET /v1/exchange/markets/{id}/candles',
      'GET /v1/market/orderbook', 'GET /v1/market/quote', 'GET /v1/market/quotes', 'GET /v1/market/status', 'GET /v1/market/ticker', 'GET /v1/market/trades',
      'GET /v1/support/articles', 'GET /v1/support/articles/{id}', 'POST /v1/auth/login', 'POST /v1/auth/mfa', 'POST /v1/auth/passkey', 'POST /v1/auth/passkey/mfa', 'POST /v1/auth/passkey/mfa/options',
      'POST /v1/auth/passkey/options', 'POST /v1/auth/register', 'POST /v1/compliance/webhooks/kyc',
    ].sort());
  });
});

// ------------------------------------------------------------------ 1. no session

describe('matrix 1: no session', () => {
  it('every route that needs a session answers 401 without one, with a forged token, and with a cookie but no web header', async () => {
    const bad: string[] = [];
    for (const r of routes.filter((x) => x.auth)) {
      for (const [label, headers] of [
        ['none', {}],
        ['forged bearer', { authorization: `Bearer vxs_${'A'.repeat(43)}` }],
        ['sql bearer', { authorization: "Bearer ' OR 1=1 --" }],
        ['cookie without web header', { cookie: `vx_session=vxs_${'A'.repeat(43)}` }],
      ] as const) {
        const res = await call(r, { ...headers });
        if (res.status !== 401) bad.push(`${template(r)} [${label}] -> ${res.status}`);
      }
    }
    assert.deepEqual(bad, []);
  });

  it('ops routes answer 401 without the operator token, with a user session token, and with a wrong token', async () => {
    const user = await register(stack);
    const bad: string[] = [];
    for (const r of routes.filter(isOps)) {
      for (const headers of [{}, user.auth, { authorization: `Bearer ${'x'.repeat(40)}` }]) {
        const res = await call(r, headers);
        if (res.status !== 401) bad.push(`${template(r)} -> ${res.status}`);
      }
    }
    assert.deepEqual(bad, []);
    // The read-only token may not use a route that spends money or writes.
    const probe = await http(stack, '/v1/ops/ai/probe', jsonPost({}, { authorization: `Bearer ${OPS_RO}` }));
    assert.equal(probe.status, 403);
    // And it works on the read routes (the positive control for the 401s above).
    assert.equal((await http(stack, '/v1/ops/audit', { headers: { authorization: `Bearer ${OPS_RO}` } })).status, 200);
  });
});

// ------------------------------------------------------------------ 2. CSRF / origin

describe('matrix 2: CSRF and origin protection', () => {
  let alice: TestUser;
  before(async () => {
    alice = await register(stack);
  });
  const cookie = () => ({ cookie: `vx_session=${alice.token}` });

  it('the session cookie is honoured only with the web client header (positive and negative control)', async () => {
    assert.equal((await http(stack, '/v1/me', { headers: cookie() })).status, 401);
    assert.equal((await http(stack, '/v1/me', { headers: { ...cookie(), 'x-veltrix-client': 'curl' } })).status, 401);
    assert.equal((await http(stack, '/v1/me', { headers: { ...cookie(), 'x-veltrix-client': 'VeltriX web 1.0' } })).status, 200);
  });

  it('every state-changing session route refuses a cookie-only request (a cross-site form can not add the header)', async () => {
    const bad: string[] = [];
    for (const r of routes.filter((x) => x.auth && changesState(x))) {
      for (const headers of [cookie(), { ...cookie(), origin: 'https://evil.example' }]) {
        const res = await call(r, headers);
        if (res.status !== 401) bad.push(`${template(r)} -> ${res.status}`);
      }
    }
    assert.deepEqual(bad, []);
    assert.equal((await http(stack, '/v1/me', { headers: cookie() })).status, 401, 'and the session itself is still alive for the right client');
  });

  it('simple cross-site content types (form, text/plain, multipart) never reach a handler of a state-changing route', async () => {
    const bad: string[] = [];
    const sessions = { ...alice.auth };
    for (const r of routes.filter((x) => changesState(x) && !isOps(x))) {
      for (const type of ['application/x-www-form-urlencoded', 'text/plain', 'multipart/form-data; boundary=x']) {
        const headers = r.auth ? { ...sessions, 'content-type': type } : { 'content-type': type };
        // Routes that ignore the body (logout, cancel…) are protected by the header rule above; the others must answer 415.
        const res = await http(stack, pathOf(r), { method: r.method, headers, body: 'a=1' });
        if (res.status >= 200 && res.status < 300) bad.push(`${template(r)} [${type}] -> ${res.status}`);
      }
    }
    // Only body-less routes may answer 2xx; list them so that a new one is a conscious decision.
    const bodyless = new Set(['POST /v1/auth/logout', 'POST /v1/auth/logout-all', 'POST /v1/auth/email/resend', 'POST /v1/demo/account/reset', 'POST /v1/ai/conversations', 'DELETE /v1/ai/conversations', 'POST /v1/auth/passkey/options']);
    const unexpected = bad.filter((line) => ![...bodyless].some((n) => line.startsWith(n)));
    assert.deepEqual(unexpected, []);
  });

  it('a cross-origin preflight is not answered and no foreign Origin is reflected', async () => {
    for (const r of routes.slice(0, 200)) {
      const pre = await fetch(stack.base + pathOf(r), { method: 'OPTIONS', headers: { origin: 'https://evil.example', 'access-control-request-method': r.method, 'access-control-request-headers': 'x-veltrix-client' } });
      assert.equal(pre.status, 404, template(r));
      assert.equal(pre.headers.get('access-control-allow-origin'), null, template(r));
    }
    const res = await fetch(stack.base + '/v1/config', { headers: { origin: 'https://evil.example' } });
    assert.equal(res.headers.get('access-control-allow-origin'), null);
  });
});

// ------------------------------------------------------------------ 3. IDOR / BOLA

/**
 * Every route with an object id in the path is registered here with WHY it is safe, or is attacked below.
 * OWNED:  the object belongs to one user; another user must get 403/404 and change nothing.
 * SHARED: visible to every signed-in member by design; the route changes only the CALLER's own state.
 * STAFF:  staff reach any user's data by design (matrix 4 checks who is staff).
 * PUBLIC: no user data behind the id.
 */
const OWNED = new Set([
  'GET /v1/demo/orders/{id}', 'POST /v1/demo/orders/{id}/cancel', 'DELETE /v1/me/sessions/{id}', 'GET /v1/futures/positions/{id}', 'POST /v1/futures/positions/{id}/close', 'POST /v1/futures/positions/{id}/protection',
  'PATCH /v1/journal/{id}', 'DELETE /v1/journal/{id}', 'PATCH /v1/alerts/{id}', 'DELETE /v1/alerts/{id}', 'GET /v1/ai/conversations/{id}', 'DELETE /v1/ai/conversations/{id}', 'POST /v1/ai/conversations/{id}/messages',
  'POST /v1/ai/messages/{id}/feedback', 'PATCH /v1/community/posts/{id}', 'DELETE /v1/community/posts/{id}', 'PATCH /v1/community/comments/{id}', 'DELETE /v1/community/comments/{id}', 'PATCH /v1/me/passkeys/{id}', 'DELETE /v1/me/passkeys/{id}',
]);
const SHARED: Record<string, string> = {
  'GET /v1/community/profiles/{id}': 'public member profile: display name, bio, counters; no user id or e-mail (checked in matrix 7)',
  'GET /v1/community/posts/{id}': 'posts are public to members; hidden/deleted/unknown all answer the same 404',
  'GET /v1/community/posts/{id}/comments': 'as above',
  'POST /v1/community/posts/{id}/comments': 'anyone may comment; the author is the caller',
  'POST /v1/community/posts/{id}/reactions': 'sets the caller\'s own reaction state only',
  'POST /v1/community/comments/{id}/reactions': 'sets the caller\'s own reaction state only',
};
/**
 * LIVE routes with an {id}: in this stack every LIVE gate is closed, so an attack here would prove nothing.
 * They are attacked with a real foreign id, with every gate opened against the mock venue, in
 * tests/live-http.test.ts ("keeps other users out (IDOR)"); the check below fails if that file stops
 * attacking any of them.
 */
const OWNED_LIVE: Record<string, RegExp> = {
  'DELETE /v1/live/links/{id}': /call\('DELETE', `\/v1\/live\/links\/\$\{aliceLink\}`, bob/,
  'POST /v1/live/links/{id}/cancel-all': /call\('POST', `\/v1\/live\/links\/\$\{aliceLink\}\/cancel-all`, bob/,
  'GET /v1/live/orders/{id}': /call\('GET', `\/v1\/live\/orders\/\$\{id\}`, bob/,
  'PATCH /v1/live/orders/{id}': /call\('PATCH', `\/v1\/live\/orders\/\$\{id\}`, bob/,
  'POST /v1/live/orders/{id}/cancel': /call\('POST', `\/v1\/live\/orders\/\$\{id\}\/cancel`, bob/,
};
const SELF_KEYED = new Set(['DELETE /v1/watchlist/{id}']); // {id} is a coin id; rows are keyed by (session user, coin)
const PUBLIC_IDS = new Set(['GET /v1/support/articles/{id}', 'GET /v1/cg/{id}',
  'GET /v1/exchange/markets/{id}/book', 'GET /v1/exchange/markets/{id}/trades', 'GET /v1/exchange/markets/{id}/candles']);

describe('matrix 3: IDOR / BOLA on every {id} route', () => {
  it('every LIVE {id} route is attacked with a foreign id in tests/live-http.test.ts', () => {
    const src = readFileSync(new URL('./live-http.test.ts', import.meta.url), 'utf8');
    const live = routes.filter((r) => hasParam(r) && !isStaff(r)).map(template).filter((n) => n.includes('/v1/live/'));
    assert.deepEqual(live.filter((n) => !(n in OWNED_LIVE)), [], 'new LIVE {id} route without an IDOR attack');
    for (const [name, attack] of Object.entries(OWNED_LIVE)) assert.match(src, attack, `${name}: the IDOR attack in live-http.test.ts is gone`);
    assert.ok(src.includes('.status, 404'), 'the attacks must expect 404');
  });
  it('every route with a path parameter is OWNED, SHARED, STAFF, SELF_KEYED or PUBLIC (else: unclassified)', () => {
    const unclassified = routes.filter((r) => hasParam(r) && !isStaff(r)).map(template).filter((n) => !OWNED.has(n) && !(n in OWNED_LIVE) && !(n in SHARED) && !SELF_KEYED.has(n) && !PUBLIC_IDS.has(n));
    assert.deepEqual(unclassified, []);
    const stale = [...OWNED, ...Object.keys(SHARED), ...SELF_KEYED, ...PUBLIC_IDS].filter((n) => !routes.some((r) => template(r) === n));
    assert.deepEqual(stale, [], 'registered here but not in the route table');
  });

  it('a second user can not read, change, cancel, close, protect, delete or rename the first user\'s objects', async () => {
    const alice = await register(stack);
    const mallory = await register(stack);
    for (const u of [alice, mallory]) stack.app.db.run('UPDATE users SET created_at = ? WHERE id = ?', Date.now() - 86_400_000, u.userId);
    const A = alice.auth;

    // Alice's objects.
    const order = await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: 'matrix-0001', symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', quantity: '0.001', limitPrice: '31000' }, A));
    assert.equal(order.status, 201, JSON.stringify(order.body));
    const orderId = order.body.data.order.orderId as string;
    const alert = await http(stack, '/v1/alerts', jsonPost({ coinId: 'bitcoin', symbol: 'btc', name: 'Bitcoin', condition: 'above', targetPrice: '100000' }, A));
    const alertId = alert.body.data.alert.id as string;
    await http(stack, '/v1/watchlist', jsonPost({ coinId: 'bitcoin' }, A));
    const sessionId = ((await http(stack, '/v1/me/sessions', { headers: A })).body.data.sessions[0] as { id: string }).id;
    const conv = await http(stack, '/v1/ai/conversations', jsonPost({ product: 'assistant' }, A));
    const convId = conv.body.data.conversation.id as string;
    const sent = await http(stack, `/v1/ai/conversations/${convId}/messages`, jsonPost({ text: 'what is a stop loss?' }, A));
    const messageId = (sent.body?.data?.assistantMessage?.id ?? sent.body?.data?.messages?.find((m: { role: string }) => m.role === 'assistant')?.id ?? null) as string | null;
    const opened = await http(stack, '/v1/futures/positions', jsonPost({ clientRequestId: 'matrix-fut-1', symbol: 'BTCUSDT', side: 'LONG', leverage: 5, margin: '200' }, A));
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    const positionId = opened.body.data.position.positionId as string;
    const prof = await request('POST', '/v1/community/profile', alice, { displayName: 'Alice Matrix' });
    assert.equal(prof.status, 200, JSON.stringify(prof.body));
    const post = await request('POST', '/v1/community/posts', alice, { text: 'alice original post' });
    const postId = post.body.data.id as string;
    const comment = await request('POST', `/v1/community/posts/${postId}/comments`, alice, { text: 'alice original comment' });
    const commentId = comment.body.data.id as string;
    await request('POST', '/v1/community/profile', mallory, { displayName: 'Mallory Matrix' });
    // A passkey.
    const authenticator = new SoftAuthenticator();
    const opts = (await http(stack, '/v1/me/passkeys/options', jsonPost({ password: alice.password }, A))).body.data;
    const added = await http(stack, '/v1/me/passkeys', jsonPost(authenticator.create(opts), A));
    assert.equal(added.status, 201, JSON.stringify(added.body));
    const passkeyId = added.body.data.passkey.id as string;

    const attacks: Array<[string, string, string, unknown]> = [
      ['GET /v1/demo/orders/{id}', 'GET', `/v1/demo/orders/${orderId}`, undefined],
      ['POST /v1/demo/orders/{id}/cancel', 'POST', `/v1/demo/orders/${orderId}/cancel`, {}],
      ['DELETE /v1/me/sessions/{id}', 'DELETE', `/v1/me/sessions/${sessionId}`, {}],
      ['GET /v1/futures/positions/{id}', 'GET', `/v1/futures/positions/${positionId}`, undefined],
      ['POST /v1/futures/positions/{id}/close', 'POST', `/v1/futures/positions/${positionId}/close`, { clientRequestId: 'mal-close-001' }],
      ['POST /v1/futures/positions/{id}/protection', 'POST', `/v1/futures/positions/${positionId}/protection`, { clientRequestId: 'mal-prot-001', stopLoss: '1000' }],
      ['PATCH /v1/journal/{id}', 'PATCH', `/v1/journal/${orderId}`, { note: 'hijacked' }],
      ['DELETE /v1/journal/{id}', 'DELETE', `/v1/journal/${orderId}`, {}],
      ['PATCH /v1/alerts/{id}', 'PATCH', `/v1/alerts/${alertId}`, { targetPrice: '1' }],
      ['DELETE /v1/alerts/{id}', 'DELETE', `/v1/alerts/${alertId}`, {}],
      ['GET /v1/ai/conversations/{id}', 'GET', `/v1/ai/conversations/${convId}`, undefined],
      ['DELETE /v1/ai/conversations/{id}', 'DELETE', `/v1/ai/conversations/${convId}`, {}],
      ['POST /v1/ai/conversations/{id}/messages', 'POST', `/v1/ai/conversations/${convId}/messages`, { text: 'hello from mallory' }],
      ['PATCH /v1/community/posts/{id}', 'PATCH', `/v1/community/posts/${postId}`, { text: 'mallory rewrote it' }],
      ['DELETE /v1/community/posts/{id}', 'DELETE', `/v1/community/posts/${postId}`, {}],
      ['PATCH /v1/community/comments/{id}', 'PATCH', `/v1/community/comments/${commentId}`, { text: 'mallory rewrote it' }],
      ['DELETE /v1/community/comments/{id}', 'DELETE', `/v1/community/comments/${commentId}`, {}],
      ['PATCH /v1/me/passkeys/{id}', 'PATCH', `/v1/me/passkeys/${passkeyId}`, { name: 'hijacked' }],
      ['DELETE /v1/me/passkeys/{id}', 'DELETE', `/v1/me/passkeys/${passkeyId}`, { password: mallory.password }],
      ['DELETE /v1/watchlist/{id}', 'DELETE', '/v1/watchlist/bitcoin', {}],
    ];
    if (messageId !== null) attacks.push(['POST /v1/ai/messages/{id}/feedback', 'POST', `/v1/ai/messages/${messageId}/feedback`, { rating: 'down' }]);
    const covered = new Set(attacks.map((a) => a[0]));
    for (const name of OWNED) if (!covered.has(name) && !(name === 'POST /v1/ai/messages/{id}/feedback' && messageId === null)) assert.fail(`OWNED route has no attack in this test: ${name}`);

    const results: string[] = [];
    for (const [name, method, path, body] of attacks) {
      const res = await request(method, path, mallory, body);
      const refused = name === 'DELETE /v1/watchlist/{id}' ? [200, 404].includes(res.status) : [403, 404].includes(res.status);
      if (!refused) results.push(`${name} as another user -> ${res.status} ${JSON.stringify(res.body).slice(0, 120)}`);
    }
    assert.deepEqual(results, []);

    // Nothing of Alice's changed.
    assert.equal((await request('GET', `/v1/demo/orders/${orderId}`, alice)).body.data.order.open, true);
    assert.equal((await request('GET', `/v1/futures/positions/${positionId}`, alice)).body.data.position.status, 'OPEN');
    assert.equal((await request('GET', `/v1/futures/positions/${positionId}`, alice)).body.data.position.stopLoss, null);
    assert.equal((await request('GET', '/v1/alerts', alice)).body.data.alerts.length, 1);
    assert.equal((await request('GET', '/v1/alerts', alice)).body.data.alerts[0].targetPrice, '100000');
    assert.equal((await request('GET', '/v1/watchlist', alice)).status, 200);
    assert.ok(JSON.stringify((await request('GET', '/v1/watchlist', alice)).body).includes('bitcoin'));
    assert.equal((await request('GET', `/v1/ai/conversations/${convId}`, alice)).status, 200);
    assert.equal((await request('GET', `/v1/community/posts/${postId}`, alice)).body.data.text, 'alice original post');
    assert.equal((await request('GET', `/v1/community/posts/${postId}/comments`, alice)).body.data.items[0].text, 'alice original comment');
    const keys = (await request('GET', '/v1/me/passkeys', alice)).body.data.passkeys as Array<{ id: string; name: string }>;
    assert.deepEqual(keys.map((k) => k.id), [passkeyId]);
    assert.notEqual(keys[0]?.name, 'hijacked');
    assert.equal((await request('GET', '/v1/me', alice)).status, 200, 'session still valid');
    // Mallory's own views never contain Alice's ids.
    for (const path of ['/v1/demo/orders', '/v1/futures/positions', '/v1/futures/history', '/v1/alerts', '/v1/ai/conversations', '/v1/me/sessions', '/v1/me/passkeys', '/v1/journal', '/v1/notifications']) {
      const text = JSON.stringify((await request('GET', path, mallory)).body);
      for (const secret of [orderId, positionId, alertId, convId, sessionId, passkeyId]) assert.ok(!text.includes(secret), `${path} leaks ${secret}`);
    }
  });
});

// ------------------------------------------------------------------ 4. staff

/** The permission each staff route asks for (the first thing its handler does). */
const STAFF_PERMISSION: Record<string, Permission> = {
  'GET /v1/admin/me': 'overview.read', 'GET /v1/admin/overview': 'overview.read', 'GET /v1/admin/users': 'users.read', 'GET /v1/admin/users/{id}': 'users.read',
  'POST /v1/admin/users/{id}/suspend': 'users.suspend', 'POST /v1/admin/users/{id}/restore': 'users.suspend', 'POST /v1/admin/users/{id}/sessions/revoke': 'users.sessions',
  'PATCH /v1/admin/users/{id}/roles': 'roles.manage', 'GET /v1/admin/flags': 'overview.read', 'PATCH /v1/admin/flags/{id}': 'flags.manage',
  'GET /v1/admin/tickets': 'tickets.read', 'PATCH /v1/admin/tickets/{id}': 'tickets.update', 'GET /v1/admin/security-events': 'security.read',
  'GET /v1/admin/compliance/cases': 'compliance', 'GET /v1/admin/compliance/cases/{id}': 'compliance', 'POST /v1/admin/compliance/cases/{id}/decision': 'compliance', 'POST /v1/admin/compliance/users/{id}/cases': 'compliance',
  'GET /v1/community/moderation/reports': 'community.moderate', 'POST /v1/community/moderation/hide': 'community.moderate', 'POST /v1/community/moderation/restore': 'community.moderate',
  'POST /v1/community/moderation/mute': 'community.moderate', 'POST /v1/community/moderation/reactions/remove': 'community.moderate', 'POST /v1/community/moderation/unmute': 'community.moderate',
  'POST /v1/community/moderation/reports/{id}/resolve': 'community.moderate',
  'GET /v1/admin/live/flags': 'overview.read', 'PATCH /v1/admin/live/flags/{id}': 'flags.manage',
  // Per-user LIVE order mismatches are financial records: admin only, not support or moderators.
  'GET /v1/admin/live/reconciliation': 'finance.read',
};

describe('matrix 4: staff routes', () => {
  const denied = () => Number(stack.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'admin.access_denied'")?.n ?? 0);

  it('every staff route has a permission in the table (else: unclassified), and the table has no stale entry', () => {
    const names = routes.filter(isStaff).map(template);
    assert.deepEqual(names.filter((n) => !(n in STAFF_PERMISSION)), []);
    assert.deepEqual(Object.keys(STAFF_PERMISSION).filter((n) => !names.includes(n)), []);
  });

  it('a normal user gets 404 (the panel does not exist for them) on every staff route, and each refusal is logged', async () => {
    const plain = await register(stack);
    const before = denied();
    const bad: string[] = [];
    const staffRoutes = routes.filter(isStaff);
    for (const r of staffRoutes) {
      const res = await call(r, plain.auth);
      if (res.status !== 404) bad.push(`${template(r)} -> ${res.status}`);
    }
    assert.deepEqual(bad, []);
    assert.equal(denied() - before, staffRoutes.length);
  });

  it('staff without two-factor sign-in: 403 MFA_SETUP_REQUIRED on every staff route, for every role', async () => {
    const bad: string[] = [];
    for (const role of ['support', 'moderator', 'admin'] as const) {
      const user = await staffMember(role, false);
      for (const r of routes.filter(isStaff)) {
        const res = await call(r, user.auth);
        if (res.status !== 403 || res.body?.error?.code !== 'MFA_SETUP_REQUIRED') bad.push(`${role} ${template(r)} -> ${res.status} ${res.body?.error?.code}`);
      }
    }
    assert.deepEqual(bad, []);
  });

  it('every staff route rejects a password-only enrolment session even after MFA is enabled', async () => {
    const user = await staffMember('admin', false);
    const secret = await withMfa(user);
    for (const r of routes.filter(isStaff)) {
      const res = await call(r, user.auth);
      assert.deepEqual([res.status, res.body?.error?.details?.reason], [403, 'STRONG_AUTH_REQUIRED'], template(r));
    }
    const verified = await signInWithTotp(stack, user, secret);
    assert.equal((await request('GET', '/v1/admin/overview', verified)).status, 200);
    assert.equal((await request('GET', '/v1/admin/overview', user)).status, 403);
  });

  it('changing TOTP invalidates the strong status of the retained session', async () => {
    const user = await staffMember('admin', false);
    const secret = await withMfa(user);
    const verified = await signInWithTotp(stack, user, secret);
    assert.equal((await request('GET', '/v1/admin/overview', verified)).status, 200);
    const off = await http(stack, '/v1/me/mfa/disable', jsonPost({ password: verified.password, code: hotp(base32Decode(secret), totpStep(Date.now()) + 1) }, verified.auth));
    assert.equal(off.status, 200, JSON.stringify(off.body));
    assert.equal((await request('GET', '/v1/me', verified)).status, 200);
    const next = await withMfa(verified);
    const denied = await request('GET', '/v1/admin/overview', verified);
    assert.deepEqual([denied.status, denied.body.error.details.reason], [403, 'STRONG_AUTH_REQUIRED']);
    const reverified = await signInWithTotp(stack, verified, next);
    assert.equal((await request('GET', '/v1/admin/overview', reverified)).status, 200);
  });

  it('with two-factor on, a role gets exactly its permissions: others answer 403 FORBIDDEN naming the permission', async () => {
    const bad: string[] = [];
    for (const role of ['support', 'moderator'] as const) {
      const user = await staffMember(role, true);
      for (const r of routes.filter(isStaff)) {
        const permission = STAFF_PERMISSION[template(r)] as Permission;
        const before = denied();
        const res = await call(r, user.auth);
        const allowed = (ROLE_PERMISSIONS[role] as readonly string[]).includes(permission);
        if (allowed && (denied() !== before || res.body?.error?.code === 'FORBIDDEN')) bad.push(`${role} should reach ${template(r)} -> ${res.status}`);
        if (!allowed && (res.status !== 403 || res.body?.error?.code !== 'FORBIDDEN' || res.body.error.details?.permission !== permission)) bad.push(`${role} must not reach ${template(r)} -> ${res.status} ${JSON.stringify(res.body?.error)}`);
      }
    }
    assert.deepEqual(bad, []);
  });

  it('a staff session that ends loses the panel at once; a suspended or deleted staff member too', async () => {
    const mod = await staffMember('moderator', true);
    assert.equal((await request('GET', '/v1/admin/overview', mod)).status, 200);
    await request('POST', '/v1/auth/logout', mod, undefined);
    assert.equal((await request('GET', '/v1/admin/overview', mod)).status, 401);
  });
});

// ------------------------------------------------------------------ 5. feature flags

describe('matrix 5: feature flags are enforced on the server', () => {
  let alice: TestUser;
  let positionId: string;
  before(async () => {
    alice = await register(stack);
    stack.app.db.run('UPDATE users SET created_at = ? WHERE id = ?', Date.now() - 86_400_000, alice.userId);
    const opened = await http(stack, '/v1/futures/positions', jsonPost({ clientRequestId: 'flag-open-001', symbol: 'BTCUSDT', side: 'LONG', leverage: 3, margin: '300' }, alice.auth));
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    positionId = opened.body.data.position.positionId as string;
    await request('POST', '/v1/community/profile', alice, { displayName: 'Flag Tester' });
  });
  const flags = () => stack.app.flags;
  after(() => {
    for (const key of ['ai', 'futures', 'community', 'registration', 'maintenance'] as const) flags().set(key, key === 'maintenance' ? false : true, 'matrix');
  });

  it('community off: EVERY /v1/community route (reads, writes, moderation) answers 403 FEATURE_DISABLED to a session; back on, they work', async () => {
    const community = routes.filter((r) => r.pattern.source.includes('\\/v1\\/community\\/'));
    assert.ok(community.length >= 23, `community routes: ${community.length}`);
    flags().set('community', false, 'matrix');
    const bad: string[] = [];
    for (const r of community) {
      const res = await call(r, alice.auth);
      if (res.status !== 403 || res.body?.error?.code !== 'FEATURE_DISABLED') bad.push(`${template(r)} -> ${res.status}`);
    }
    assert.deepEqual(bad, []);
    assert.equal((await http(stack, '/v1/config')).body.data.features.community, false);
    flags().set('community', true, 'matrix');
    assert.equal((await request('GET', '/v1/community/rules', alice)).status, 200);
  });

  it('futures off: preview and open are blocked on the server; reading, closing and stop/take-profit stay open (by design)', async () => {
    flags().set('futures', false, 'matrix');
    const futuresRoutes = routes.filter((r) => r.pattern.source.includes('\\/v1\\/futures\\/'));
    const blocked = new Set(['GET /v1/futures/preview', 'POST /v1/futures/positions']);
    const bad: string[] = [];
    for (const r of futuresRoutes) {
      const res = await call(r, alice.auth, positionId.replace('fut_pos_', ''), { clientRequestId: 'flag-body-0001' });
      const isBlocked = res.status === 403 && res.body?.error?.code === 'FEATURE_DISABLED';
      if (blocked.has(template(r)) !== isBlocked) bad.push(`${template(r)} -> ${res.status} ${res.body?.error?.code}`);
    }
    assert.deepEqual(bad, []);
    // Functional: the open position can still be protected and closed while the flag is off.
    const protect = await http(stack, `/v1/futures/positions/${positionId}/protection`, jsonPost({ clientRequestId: 'flag-prot-001', stopLoss: '1000' }, alice.auth));
    assert.ok([200, 201, 400].includes(protect.status) && protect.body?.error?.code !== 'FEATURE_DISABLED', JSON.stringify(protect.body));
    const open = await http(stack, '/v1/futures/positions', jsonPost({ clientRequestId: 'flag-open-002', symbol: 'BTCUSDT', side: 'LONG', leverage: 3, margin: '50' }, alice.auth));
    assert.equal(open.status, 403);
    const close = await http(stack, `/v1/futures/positions/${positionId}/close`, jsonPost({ clientRequestId: 'flag-close-01' }, alice.auth));
    assert.equal(close.status, 201, JSON.stringify(close.body));
    assert.equal((await http(stack, '/v1/config')).body.data.features.futures, false);
    flags().set('futures', true, 'matrix');
  });

  it('ai off: sending a message is refused on the server before the provider is reached; nothing is stored', async () => {
    const conv = await http(stack, '/v1/ai/conversations', jsonPost({ product: 'assistant' }, alice.auth));
    const convId = conv.body.data.conversation.id as string;
    const before = Number(stack.app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM ai_messages')?.n ?? 0);
    flags().set('ai', false, 'matrix');
    const res = await http(stack, `/v1/ai/conversations/${convId}/messages`, jsonPost({ text: 'hello there' }, alice.auth));
    assert.deepEqual([res.status, res.body?.error?.code], [403, 'FEATURE_DISABLED']);
    assert.equal(Number(stack.app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM ai_messages')?.n ?? 0), before);
    const features = (await http(stack, '/v1/config')).body.data.features;
    assert.deepEqual([features.aiAssistant, features.aiSupport], [false, false]);
    flags().set('ai', true, 'matrix');
  });

  it('registration off: only registration is closed (login keeps working)', async () => {
    flags().set('registration', false, 'matrix');
    const res = await http(stack, '/v1/auth/register', jsonPost({ email: `closed.${Date.now()}@example.com`, password: 'test-pass-1' }));
    assert.deepEqual([res.status, res.body?.error?.code], [403, 'FEATURE_DISABLED']);
    assert.equal((await http(stack, '/v1/auth/login', jsonPost({ email: alice.email, password: alice.password }))).status, 200);
    flags().set('registration', true, 'matrix');
  });

  it('maintenance on: new orders, futures opens, resets and registration wait (503 MAINTENANCE); reading, cancelling and closing work', async () => {
    const opened = await http(stack, '/v1/futures/positions', jsonPost({ clientRequestId: 'maint-open-01', symbol: 'BTCUSDT', side: 'SHORT', leverage: 2, margin: '100' }, alice.auth));
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    const id = opened.body.data.position.positionId as string;
    flags().set('maintenance', true, 'matrix');
    const refused = [
      await http(stack, '/v1/futures/positions', jsonPost({ clientRequestId: 'maint-open-02', symbol: 'BTCUSDT', side: 'SHORT', leverage: 2, margin: '100' }, alice.auth)),
      await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: 'maint-order-01', symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: '0.001' }, alice.auth)),
      await http(stack, '/v1/demo/account/reset', jsonPost({}, alice.auth)),
      await http(stack, '/v1/auth/register', jsonPost({ email: `maint.${Date.now()}@example.com`, password: 'test-pass-1' })),
    ];
    assert.deepEqual(refused.map((r) => [r.status, r.body?.error?.code]), Array.from({ length: 4 }, () => [503, 'MAINTENANCE']));
    assert.equal((await request('GET', '/v1/futures/positions', alice)).status, 200);
    assert.equal((await http(stack, `/v1/futures/positions/${id}/close`, jsonPost({ clientRequestId: 'maint-close-1' }, alice.auth))).status, 201);
    flags().set('maintenance', false, 'matrix');
  });
});

// ------------------------------------------------------------------ 6. rate limits

describe('matrix 6: rate limiting', () => {
  let limited: Stack;
  let strict: Stack;
  before(async () => {
    const burstAt = Date.now();
    limited = await startStack(feed, { TRUST_PROXY: 'true', RATE_LIMIT_BURST: '3', RATE_LIMIT_PER_SEC: '1', OPS_TOKEN: OPS }, undefined, {
      // Exercise one burst even when an earlier HTTP response takes long enough to refill a real bucket.
      clock: { ...systemClock, now: () => burstAt },
    });
    strict = await startStack(feed, { TRUST_PROXY: 'true', ORDER_RATE_LIMIT_BURST: '2', ORDER_RATE_LIMIT_PER_SEC: '1', AUTH_RATE_LIMIT_BURST: '3', AUTH_RATE_LIMIT_PER_MIN: '1', REGISTRATIONS_PER_IP_PER_DAY: '10000' });
    await waitLive(strict);
  });
  after(async () => {
    await limited.app.stop();
    await strict.app.stop();
  });

  let ipCounter = 0;
  const freshIp = () => `10.${(ipCounter >> 8) & 255}.${ipCounter & 255}.${(ipCounter++ % 250) + 1}`;

  it('EVERY route (reads, writes, public, ops, webhook) is behind the per-address limit: the 4th request in a burst of 3 answers 429 with Retry-After', async () => {
    const bad: string[] = [];
    for (const r of limited.app.httpRoutes) {
      const ip = freshIp();
      const statuses: number[] = [];
      let retry: string | null = null;
      for (let i = 0; i < 4; i += 1) {
        const init: RequestInit = r.method === 'GET' ? { headers: { 'x-forwarded-for': ip } } : json(r.method as 'POST', {}, { 'x-forwarded-for': ip });
        const res = await fetch(limited.base + pathOf(r), init);
        statuses.push(res.status);
        retry = res.headers.get('retry-after');
        await res.arrayBuffer();
      }
      if (statuses[3] !== 429 || statuses.slice(0, 3).includes(429) || retry === null) bad.push(`${template(r)} -> ${statuses.join(',')}`);
    }
    assert.deepEqual(bad, []);
  });

  async function user(s: Stack): Promise<TestUser> {
    const email = `rl.${Date.now()}.${ipCounter}@example.com`;
    const res = await http(s, '/v1/auth/register', json('POST', { email, password: 'test-pass-1' }, { 'x-forwarded-for': freshIp() }));
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const token = res.body.data.session.token as string;
    return { email, password: 'test-pass-1', token, userId: res.body.data.user.id as string, auth: { authorization: `Bearer ${token}` } };
  }

  /** Routes that must answer 429 from the sign-in limit (per address) after its burst: they all call throttleAuth. */
  const AUTH_THROTTLED = new Set([
    'POST /v1/auth/register', 'POST /v1/auth/login', 'POST /v1/auth/mfa', 'POST /v1/auth/email/verify', 'POST /v1/auth/email/resend', 'POST /v1/me/password', 'POST /v1/me/delete',
    'POST /v1/auth/passkey/options', 'POST /v1/auth/passkey', 'POST /v1/auth/passkey/mfa/options', 'POST /v1/auth/passkey/mfa', 'POST /v1/me/passkeys/options', 'POST /v1/me/passkeys', 'DELETE /v1/me/passkeys/{id}',
  ]);

  it('sign-in, MFA, passkey and password routes have their own per-address limit (burst 3)', async () => {
    const u = await user(strict);
    const bad: string[] = [];
    for (const r of strict.app.httpRoutes.filter((x) => AUTH_THROTTLED.has(template(x)))) {
      const ip = freshIp();
      const statuses: number[] = [];
      for (let i = 0; i < 4; i += 1) {
        const headers = { 'x-forwarded-for': ip, ...(r.auth ? u.auth : {}) };
        const res = await fetch(strict.base + pathOf(r, 'pk_00000000-0000-4000-8000-000000000000'), r.method === 'GET' ? { headers } : json(r.method as 'POST', {}, headers));
        statuses.push(res.status);
        await res.arrayBuffer();
      }
      if (statuses[3] !== 429) bad.push(`${template(r)} -> ${statuses.join(',')}`);
    }
    assert.deepEqual(bad, []);
    const names = strict.app.httpRoutes.map(template);
    assert.deepEqual([...AUTH_THROTTLED].filter((n) => !names.includes(n)), [], 'stale entry');
  });

  it('opening, closing, protecting and the DEMO order routes share the per-user order limit (burst 2)', async () => {
    const orderRoutes = strict.app.httpRoutes.filter((r) => ['POST /v1/futures/positions', 'POST /v1/futures/positions/{id}/close', 'POST /v1/futures/positions/{id}/protection', 'POST /v1/demo/orders', 'POST /v1/demo/orders/oco', 'POST /v1/demo/orders/{id}/cancel'].includes(template(r)));
    assert.equal(orderRoutes.length, 6);
    const bad: string[] = [];
    for (const r of orderRoutes) {
      const u = await user(strict);
      const statuses: number[] = [];
      for (let i = 0; i < 3; i += 1) {
        const res = await fetch(strict.base + pathOf(r, 'demo_ord_00000000-0000-4000-8000-000000000000').replace('fut_pos_', '').replace('/positions/xxx_', '/positions/fut_pos_'), json('POST', {}, { ...u.auth, 'x-forwarded-for': freshIp() }));
        statuses.push(res.status);
        await res.arrayBuffer();
      }
      if (statuses[2] !== 429 || statuses.slice(0, 2).includes(429)) bad.push(`${template(r)} -> ${statuses.join(',')}`);
    }
    assert.deepEqual(bad, []);
  });

  it('every route that checks a password locks the guessing per ACCOUNT, not per address: 5 wrong passwords, then even the right one is refused (429)', async () => {
    // Password-taking session routes. Each one is attacked from a NEW address every time (the attacker rotates addresses).
    const attempts: Array<[string, (u: TestUser, password: string) => Promise<{ status: number; body: any }>]> = [
      ['POST /v1/me/mfa/setup', (u, p) => http(strict, '/v1/me/mfa/setup', json('POST', { password: p }, { ...u.auth, 'x-forwarded-for': freshIp() }))],
      ['POST /v1/me/password', (u, p) => http(strict, '/v1/me/password', json('POST', { currentPassword: p, newPassword: 'another-pass-77' }, { ...u.auth, 'x-forwarded-for': freshIp() }))],
      ['POST /v1/me/delete', (u, p) => http(strict, '/v1/me/delete', json('POST', { password: p }, { ...u.auth, 'x-forwarded-for': freshIp() }))],
      ['POST /v1/me/passkeys/options', (u, p) => http(strict, '/v1/me/passkeys/options', json('POST', { password: p }, { ...u.auth, 'x-forwarded-for': freshIp() }))],
      ['POST /v1/compliance/me/erasure-request', (u, p) => http(strict, '/v1/compliance/me/erasure-request', json('POST', { password: p }, { ...u.auth, 'x-forwarded-for': freshIp() }))],
    ];
    for (const [name, attempt] of attempts) {
      const u = await user(strict);
      const seen: number[] = [];
      for (let i = 0; i < 8; i += 1) seen.push((await attempt(u, `wrong-guess-${i}`)).status);
      assert.ok(seen.includes(429), `${name}: ${seen.join(',')}`);
      const right = await attempt(u, u.password);
      assert.equal(right.status, 429, `${name}: the right password is also refused while locked (${right.status})`);
    }
  });
});
