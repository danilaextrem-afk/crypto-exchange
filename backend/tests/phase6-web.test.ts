/**
 * Phase 6: the website on the same server. Cookie sessions (HttpOnly, never readable by the page),
 * CSRF rules, and the static site (CSP, cache, SPA fallback, no file outside the build folder).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import type { Stack } from './e2e-support.ts';
import { http, jsonPost, register, startStack, waitLive } from './e2e-support.ts';

const WEB = { 'x-veltrix-client': 'VeltriX web' };
let fake: FakeBybitServer;
let stack: Stack;
let site: string;

before(async () => {
  site = mkdtempSync(join(tmpdir(), 'vx-site-'));
  mkdirSync(join(site, '_expo', 'static', 'js', 'web'), { recursive: true });
  writeFileSync(join(site, 'index.html'), '<!doctype html><title>VeltriX</title><div id="root"></div>');
  writeFileSync(join(site, '_expo', 'static', 'js', 'web', 'entry-abc.js'), 'console.log(1)');
  writeFileSync(join(site, '.env'), 'SECRET=1');
  mkdirSync(join(site, '.git'));
  writeFileSync(join(site, '.git', 'config'), 'x');
  writeFileSync(join(tmpdir(), 'vx-outside.txt'), 'outside');
  fake = new FakeBybitServer({ deltaIntervalMs: 50 });
  stack = await startStack(await fake.start(), { WEB_DIST_DIR: site });
  await waitLive(stack);
});

after(async () => {
  await stack.app.stop();
  await fake.stop();
});

function cookieOf(res: { headers: Headers }): string {
  const raw = res.headers.get('set-cookie') ?? '';
  return raw.split(';')[0] ?? '';
}

describe('Phase 6: website sessions in an HttpOnly cookie', () => {
  it('the website gets a cookie, never the token; the mobile app still gets the token', async () => {
    const email = `web.${Date.now()}@example.com`;
    const res = await http(stack, '/v1/auth/register', jsonPost({ email, password: 'test-pass-1' }, WEB));
    assert.equal(res.status, 201);
    assert.equal(res.body.data.session.token, 'cookie', 'no secret in the page');
    const setCookie = res.headers.get('set-cookie') ?? '';
    assert.match(setCookie, /^vx_session=[^;]{20,}; Path=\/; HttpOnly; SameSite=Strict; Secure; Max-Age=2592000$/);
    assert.equal(res.headers.get('cache-control'), 'no-store');

    const cookie = cookieOf(res);
    const me = await http(stack, '/v1/me', { headers: { ...WEB, cookie } });
    assert.equal(me.status, 200);
    assert.equal(me.body.data.user.email, email);

    const mobile = await register(stack);
    assert.notEqual(mobile.token, 'cookie');
    assert.equal(mobile.token.length > 20, true);
  });

  it('CSRF: the cookie alone (without the web client header) authenticates nothing', async () => {
    const email = `csrf.${Date.now()}@example.com`;
    const cookie = cookieOf(await http(stack, '/v1/auth/register', jsonPost({ email, password: 'test-pass-1' }, WEB)));
    assert.equal((await http(stack, '/v1/me', { headers: { cookie } })).status, 401);
    const forged = await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: 'csrf-order-01', side: 'BUY', quantity: '0.001' }, { cookie }));
    assert.equal(forged.status, 401);
    // Preflight from a foreign origin is refused: a cross-site page can not add the header.
    const preflight = await fetch(`${stack.base}/v1/demo/orders`, { method: 'OPTIONS', headers: { origin: 'https://evil.example', 'access-control-request-headers': 'x-veltrix-client' } });
    assert.equal(preflight.status, 404);
    assert.equal(preflight.headers.get('access-control-allow-origin'), null);
  });

  it('login, trade and logout through the cookie; logout clears it and the session is revoked', async () => {
    const email = `flow.${Date.now()}@example.com`;
    await http(stack, '/v1/auth/register', jsonPost({ email, password: 'test-pass-1' }, WEB));
    const login = await http(stack, '/v1/auth/login', jsonPost({ email, password: 'test-pass-1' }, WEB));
    const cookie = cookieOf(login);
    const order = await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: 'web-order-0001', side: 'BUY', quantity: '0.001' }, { ...WEB, cookie }));
    assert.equal(order.status, 201);
    assert.equal(order.body.mode, 'DEMO');
    const out = await http(stack, '/v1/auth/logout', { method: 'POST', headers: { ...WEB, cookie } });
    assert.equal(out.status, 200);
    assert.match(out.headers.get('set-cookie') ?? '', /^vx_session=; .*Max-Age=0$/);
    assert.equal((await http(stack, '/v1/me', { headers: { ...WEB, cookie } })).status, 401, 'the old cookie is dead on the server');
  });

  it('a forged or unknown cookie is refused', async () => {
    assert.equal((await http(stack, '/v1/me', { headers: { ...WEB, cookie: 'vx_session=forged-value-1234567890' } })).status, 401);
  });
});

describe('Phase 6: the website on the same server', () => {
  it('serves the app shell with CSP and security headers; client routes get the shell', async () => {
    for (const path of ['/', '/trade', '/coin/bitcoin']) {
      const res = await fetch(`${stack.base}${path}`);
      assert.equal(res.status, 200, path);
      assert.match(res.headers.get('content-type') ?? '', /^text\/html/);
      assert.match(await res.text(), /<title>VeltriX<\/title>/);
      assert.equal(res.headers.get('cache-control'), 'no-cache');
      const csp = res.headers.get('content-security-policy') ?? '';
      assert.match(csp, /script-src 'self'/);
      assert.match(csp, /connect-src 'self'/);
      assert.match(csp, /frame-ancestors 'none'/);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    }
  });

  it('hashed bundles are cached for a year; a missing asset is 404, not HTML', async () => {
    const js = await fetch(`${stack.base}/_expo/static/js/web/entry-abc.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type') ?? '', /^text\/javascript/);
    assert.equal(js.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal((await fetch(`${stack.base}/_expo/static/js/web/missing.js`)).status, 404);
  });

  it('never serves dot files or anything outside the build folder', async () => {
    for (const path of ['/.env', '/.git/config', '/%2e%2e/vx-outside.txt', '/..%2fvx-outside.txt', '/_expo/../../vx-outside.txt']) {
      const res = await fetch(`${stack.base}${path}`);
      const text = await res.text();
      assert.ok(!text.includes('SECRET=1') && !text.includes('outside'), `${path} leaked`);
      assert.equal(res.status, 404, `${path} must be 404`);
    }
    assert.equal((await fetch(`${stack.base}/`, { method: 'POST' })).status, 405);
  });

  it('the API and health keep working next to the site', async () => {
    assert.equal((await http(stack, '/health')).body.data.status, 'ok');
    assert.equal((await http(stack, '/v1/nope')).status, 404);
    assert.equal((await http(stack, '/v1/market/status')).status, 200);
  });
});
