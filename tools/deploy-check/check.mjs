// Checks a RUNNING VeltriX deployment over HTTP, as a browser and as the Android app would.
//   node tools/deploy-check/check.mjs <base-url> <phase> [state-file]
// Phases (the workflow restarts / restores the container between them):
//   first    — site, security headers, registration (web cookie), session, logout, login,
//              Android token sign-in on the same account (shared database), orders from both
//   persist  — after a container restart: the old web cookie and the Android token still work
//   restored — on a container started from a BACKUP: the same account, sessions and orders exist
//   bybit    — report what the live Bybit / CoinGecko connections really return (never fails the run)
// State (accounts, cookie, token) is kept in the state file between phases. One JSON line per check.
import { readFileSync, writeFileSync } from 'node:fs';

const [base, phase, stateFile = 'deploy-state.json'] = process.argv.slice(2);
if (!base || !phase) {
  console.error('usage: check.mjs <base-url> <first|persist|restored|bybit> [state-file]');
  process.exit(2);
}
const WEB = { 'x-veltrix-client': 'VeltriX web' };
const APP = { 'x-veltrix-client': 'VeltriX android' };
let failed = 0;

function ok(name, detail = '') {
  console.log(`  ✔ ${name}${detail ? ` — ${detail}` : ''}`);
}
function fail(name, detail) {
  failed += 1;
  console.log(`  ✖ ${name} — ${detail}`);
}
async function check(name, fn) {
  try {
    const detail = await fn();
    ok(name, typeof detail === 'string' ? detail : '');
  } catch (error) {
    fail(name, error instanceof Error ? error.message : String(error));
  }
}
async function call(path, { method = 'GET', headers = {}, body } = {}) {
  const res = await fetch(base + path, { method, headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, redirect: 'manual' });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON (HTML, plain text)
  }
  return { status: res.status, headers: res.headers, text, json };
}
const expect = (cond, msg) => {
  if (!cond) throw new Error(msg);
};
const cookieOf = (res) => (res.headers.get('set-cookie') ?? '').split(';')[0];
const load = () => JSON.parse(readFileSync(stateFile, 'utf8'));
const save = (s) => writeFileSync(stateFile, JSON.stringify(s, null, 2));

if (phase === 'first') {
  const state = { email: `deploy.${Date.now()}@example.com`, password: 'deploy-pass-2026' };
  await check('health', async () => {
    const r = await call('/health');
    expect(r.status === 200 && r.json?.data?.status === 'ok', `status ${r.status}`);
  });
  await check('site: shell on / and on a client route, CSP and security headers', async () => {
    for (const path of ['/', '/trade']) {
      const r = await call(path);
      expect(r.status === 200 && r.text.includes('<div id="root">'), `${path}: ${r.status}`);
      expect((r.headers.get('content-security-policy') ?? '').includes("script-src 'self'"), `${path}: no CSP`);
      expect(r.headers.get('x-content-type-options') === 'nosniff', `${path}: no nosniff`);
    }
  });
  await check('site: the JavaScript bundle referenced by the page is served and cached', async () => {
    const page = await call('/');
    const src = /src="(\/_expo\/static\/js\/web\/[^"]+\.js)"/.exec(page.text)?.[1];
    expect(src !== undefined, 'no bundle in index.html');
    const js = await call(src);
    expect(js.status === 200 && js.text.length > 100_000, `bundle ${js.status} ${js.text.length} bytes`);
    expect((js.headers.get('cache-control') ?? '').includes('immutable'), 'bundle not cached');
    return `${src} ${Math.round(js.text.length / 1024)} KB`;
  });
  await check('site: .env and .git → 404; path traversal never reaches a file outside the site', async () => {
    for (const p of ['/.env', '/.git/config', '/_expo/.env']) {
      const r = await call(p);
      expect(r.status === 404, `${p} → ${r.status}`);
    }
    // fetch() normalises "..", so these arrive as /etc/passwd: an app route → the app shell, never the file.
    for (const p of ['/%2e%2e/etc/passwd', '/_expo/../../etc/passwd', '/..%2f..%2fetc%2fpasswd']) {
      const r = await call(p);
      expect(!r.text.includes('root:x:'), `${p} leaked a system file`);
    }
  });
  await check('web registration: HttpOnly Secure SameSite=Strict cookie, no token in the response', async () => {
    const r = await call('/v1/auth/register', { method: 'POST', headers: WEB, body: { email: state.email, password: state.password } });
    expect(r.status === 201, `status ${r.status} ${r.text.slice(0, 200)}`);
    expect(r.json.data.session.token === 'cookie', 'token leaked into the page');
    const set = r.headers.get('set-cookie') ?? '';
    for (const flag of ['HttpOnly', 'SameSite=Strict', 'Secure']) expect(set.includes(flag), `cookie without ${flag}`);
    state.webCookie = cookieOf(r);
  });
  await check('web session: /v1/me with the cookie; the cookie without the web header is refused (CSRF)', async () => {
    const me = await call('/v1/me', { headers: { ...WEB, cookie: state.webCookie } });
    expect(me.status === 200 && me.json.data.user.email === state.email, `me ${me.status}`);
    const csrf = await call('/v1/me', { headers: { cookie: state.webCookie } });
    expect(csrf.status === 401, `cookie alone → ${csrf.status}`);
  });
  await check('web: DEMO market order', async () => {
    const r = await call('/v1/demo/orders', { method: 'POST', headers: { ...WEB, cookie: state.webCookie }, body: { clientOrderId: 'deploy-web-0001', side: 'BUY', quantity: '0.001' } });
    expect(r.status === 201 || r.status === 503, `status ${r.status}`);
    state.webOrder = r.status === 201 ? r.json.data.order.status : `market data unavailable (${r.json?.error?.code})`;
    return `order: ${state.webOrder}`;
  });
  await check('web logout: cookie cleared and the old session is dead on the server', async () => {
    const out = await call('/v1/auth/logout', { method: 'POST', headers: { ...WEB, cookie: state.webCookie } });
    expect(out.status === 200 && /Max-Age=0/.test(out.headers.get('set-cookie') ?? ''), `logout ${out.status}`);
    const after = await call('/v1/me', { headers: { ...WEB, cookie: state.webCookie } });
    expect(after.status === 401, `old cookie → ${after.status}`);
  });
  await check('web login again (new cookie)', async () => {
    const r = await call('/v1/auth/login', { method: 'POST', headers: WEB, body: { email: state.email, password: state.password } });
    expect(r.status === 200, `status ${r.status}`);
    state.webCookie = cookieOf(r);
    const me = await call('/v1/me', { headers: { ...WEB, cookie: state.webCookie } });
    expect(me.status === 200, `me ${me.status}`);
  });
  await check('wrong password is refused', async () => {
    const r = await call('/v1/auth/login', { method: 'POST', headers: WEB, body: { email: state.email, password: 'wrong-pass-1' } });
    expect(r.status === 401, `status ${r.status}`);
  });
  await check('Android app: the same account signs in with a token (shared database)', async () => {
    const r = await call('/v1/auth/login', { method: 'POST', headers: APP, body: { email: state.email, password: state.password } });
    expect(r.status === 200 && r.json.data.session.token !== 'cookie' && r.json.data.session.token.length > 20, `status ${r.status}`);
    state.appToken = r.json.data.session.token;
  });
  await check('shared data: the app sees the site\'s order and balance; an order from the app is visible on the site', async () => {
    const auth = { ...APP, authorization: `Bearer ${state.appToken}` };
    const fromSite = await call('/v1/demo/orders', { headers: auth });
    expect(fromSite.status === 200, `orders ${fromSite.status}`);
    const ids = fromSite.json.data.items.map((o) => o.clientOrderId);
    if (state.webOrder === 'FILLED') expect(ids.includes('deploy-web-0001'), `site order not visible in the app: ${ids}`);
    const fav = await call('/v1/watchlist', { method: 'POST', headers: auth, body: { coinId: 'bitcoin' } });
    expect(fav.status === 200 || fav.status === 201 || fav.status === 204, `favourite ${fav.status}`);
    const onSite = await call('/v1/watchlist', { headers: { ...WEB, cookie: state.webCookie } });
    expect(onSite.status === 200 && JSON.stringify(onSite.json).includes('bitcoin'), `favourite not visible on the site: ${onSite.status}`);
    const accApp = await call('/v1/demo/account', { headers: auth });
    const accWeb = await call('/v1/demo/account', { headers: { ...WEB, cookie: state.webCookie } });
    expect(JSON.stringify(accApp.json.data.balances) === JSON.stringify(accWeb.json.data.balances), 'balances differ between site and app');
    return `orders seen by the app: ${ids.length}; favourite and balances shared`;
  });
  save(state);
} else if (phase === 'persist' || phase === 'restored') {
  const state = load();
  await check(`${phase}: the web cookie session still works`, async () => {
    const me = await call('/v1/me', { headers: { ...WEB, cookie: state.webCookie } });
    expect(me.status === 200 && me.json.data.user.email === state.email, `me ${me.status}`);
  });
  await check(`${phase}: the Android token still works and sees the same orders and favourites`, async () => {
    const auth = { ...APP, authorization: `Bearer ${state.appToken}` };
    const orders = await call('/v1/demo/orders', { headers: auth });
    expect(orders.status === 200, `orders ${orders.status}`);
    if (state.webOrder === 'FILLED') expect(orders.json.data.items.some((o) => o.clientOrderId === 'deploy-web-0001'), 'order lost');
    const fav = await call('/v1/watchlist', { headers: auth });
    expect(JSON.stringify(fav.json).includes('bitcoin'), 'favourite lost');
  });
  await check(`${phase}: password sign-in works`, async () => {
    const r = await call('/v1/auth/login', { method: 'POST', headers: WEB, body: { email: state.email, password: state.password } });
    expect(r.status === 200, `status ${r.status}`);
  });
} else if (phase === 'bybit') {
  // Report only: what the live connections of THIS host really return right now.
  const show = async (label, path) => {
    const r = await call(path);
    const good = r.status === 200;
    const data = r.json?.ok ? r.json.data : r.json;
    const summary = good ? JSON.stringify(data).slice(0, 220) : `${r.status} ${r.json?.error?.code ?? ''} ${r.json?.error?.message ?? r.text.slice(0, 120)}`;
    console.log(`  ${good ? '● OK  ' : '○ FAIL'} ${label}: ${summary}`);
  };
  await show('Bybit WebSocket → status', '/v1/market/status?symbol=BTCUSDT');
  await show('Bybit WebSocket → quote', '/v1/market/quote?symbol=BTCUSDT');
  await show('Bybit REST kline → candles', '/v1/market/candles?symbol=BTCUSDT&interval=1h');
  await show('Bybit REST tickers → 24h', '/v1/market/ticker?symbol=BTCUSDT');
  await show('Bybit REST recent-trade → tape', '/v1/market/trades?symbol=BTCUSDT');
  await show('CoinGecko → markets', '/v1/cg/coins/markets?vs_currency=usd&per_page=1');
  process.exit(0);
}
console.log(failed === 0 ? `${phase}: all checks passed` : `${phase}: ${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
