// End-to-end check of the WEBSITE: the real production web build of the app (npx expo export -p web,
// react-native-web — no shims) served by the VeltriX server itself (WEB_DIST_DIR), in Chromium, at
// desktop (1440×900), tablet (820×1180) and phone (390×844) sizes.
// Test data comes from local provider fixtures. The demo terminal labels its simulated feed.
// Run: node tools/web-site/e2e.mjs   (SKIP_BUILD=1 reuses tools/web-site/dist)
// Screenshots: artifacts/browser/site/. Exit code 1 if a step fails or the page logs an error.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const mobileDir = join(root, 'mobile');
const backendDir = join(root, 'backend');
const dist = join(here, 'dist');
const screens = join(root, 'artifacts/browser/site');
const PORT = 8090;
const BASE = `http://127.0.0.1:${PORT}`;
rmSync(screens, { recursive: true, force: true });
mkdirSync(screens, { recursive: true });

if (!process.env.SKIP_BUILD) {
  rmSync(dist, { recursive: true, force: true });
  const env = { ...process.env };
  delete env.EXPO_PUBLIC_VELTRIX_API_URL; // the site uses its own origin
  execFileSync('npx', ['expo', 'export', '--platform', 'web', '--output-dir', dist, '--clear'], { cwd: mobileDir, env, stdio: ['ignore', 'ignore', 'inherit'] });
  console.log('built the website with expo export -p web');
}

const dataDir = mkdtempSync(join(tmpdir(), 'veltrix-site-'));
const backend = spawn(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', 'src/dev/run-fake.ts'], {
  cwd: backendDir,
  env: {
    ...process.env,
    PORT: String(PORT),
    HOST: '127.0.0.1',
    LOG_LEVEL: 'warn',
    DATABASE_PATH: join(dataDir, 'site.db'),
    WEB_DIST_DIR: dist,
    WEB_COOKIE_SECURE: 'false', // plain http on localhost only
    PASSWORD_SCRYPT_COST: '14',
    EMAIL_VERIFICATION: 'off',
    ALERTS_CHECK_INTERVAL_MS: '3000',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
backend.stderr.on('data', (d) => process.stderr.write(`[backend] ${d}`));
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('backend did not start')), 20_000);
  backend.stdout.on('data', (d) => {
    if (String(d).includes('Press Ctrl+C')) {
      clearTimeout(timer);
      resolve();
    }
  });
  backend.on('exit', (code) => reject(new Error(`backend exited ${code}`)));
});

const require = createRequire(join(root, 'tools', 'web-preview', 'e2e.mjs'));
const { chromium } = require('playwright');
// CI uses Playwright's bundled Chromium; E2E_BROWSER_PATH points at a system Chrome for local runs.
const browser = await chromium.launch(process.env.E2E_BROWSER_PATH ? { executablePath: process.env.E2E_BROWSER_PATH, args: ['--no-sandbox'] } : {});
const results = [];
const pageErrors = [];
let failed = false;
let simulatingOutage = false;

async function step(name, fn) {
  try {
    await fn();
    results.push(`  ✔ ${name}`);
  } catch (error) {
    failed = true;
    results.push(`  ✖ ${name}: ${String(error.message ?? error).split('\n').slice(0, 3).join(' | ')}`);
  }
  console.log(results.at(-1));
}

function watch(page, label) {
  page.on('pageerror', (e) => pageErrors.push(`${label}: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const t = m.text();
    // Expected: the browser logs failed requests that the app handles (401 before sign-in, aborted polls).
    if (/status of 40[14]|net::ERR_ABORTED/.test(t) || (simulatingOutage && t.includes('status of 503'))) return;
    pageErrors.push(`${label}: ${t}`);
  });
}

const email = `site.${Date.now()}@example.com`;
const password = 'site-pass-2026';

// ------------------------------------------------------------------ desktop
const desktop = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale: 'ru-RU' });
const page = await desktop.newPage();
watch(page, 'desktop');
const text = (t) => page.getByText(t, { exact: false }).first();
const shot = (n) => page.screenshot({ path: join(screens, `${n}.png`) });

await step('PWA manifest and network-only account data with an offline fallback', async () => {
  const context = await browser.newContext();
  try {
    const pwa = await context.newPage();
    await pwa.goto(BASE);
    const manifest = await pwa.request.get(`${BASE}/manifest.webmanifest`);
    if (!manifest.ok() || (await manifest.json()).display !== 'standalone') throw new Error('PWA manifest unavailable');
    await pwa.waitForFunction(() => navigator.serviceWorker.controller !== null, undefined, { timeout: 15_000 });
    await context.setOffline(true);
    await pwa.reload();
    await pwa.getByRole('heading', { name: 'Нет связи с VeltriX' }).waitFor();
    const cached = await pwa.evaluate(async () => (await (await caches.open('veltrix-public-offline-v1')).keys()).map((r) => new URL(r.url).pathname));
    if (cached.length !== 1 || cached[0] !== '/offline.html') throw new Error('Unexpected account or app data in the offline cache');
  } finally {
    await context.close();
  }
});

await step('landing: brand and aggregated CoinGecko data, without a trading venue request', async () => {
  const venueRequests = [];
  const record = (request) => { if (new URL(request.url()).pathname.startsWith('/v1/market/')) venueRequests.push(request.url()); };
  page.on('request', record);
  const res = await page.goto(`${BASE}/`);
  if (!/script-src 'self'/.test(res.headers()['content-security-policy'] ?? '')) throw new Error('no CSP on the page');
  await text('Рынок и торговля.').waitFor({ timeout: 20_000 });
  await text('CoinGecko · обновлено').waitFor({ timeout: 15_000 });
  await page.getByLabel('Обзор криптовалют за 24 часа').getByText('BTC', { exact: true }).waitFor();
  page.off('request', record);
  if (venueRequests.length !== 0) throw new Error('A venue request escaped the DEMO terminal');
  await text('реальных денег, депозитов и выводов здесь нет').waitFor();
  await page.waitForTimeout(500);
  await shot('01-landing-desktop');
});

await step('registration on the site → signed in; the session is an HttpOnly cookie, no token in page storage', async () => {
  await page.getByRole('button', { name: 'Открыть демо-счёт' }).first().click();
  await page.getByLabel('Почта').fill(email);
  await page.getByLabel('Пароль', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Создать аккаунт' }).last().click();
  await text('Демо-счёт').waitFor({ timeout: 20_000 });
  const cookies = await desktop.cookies(BASE);
  const session = cookies.find((c) => c.name === 'vx_session');
  if (session === undefined) throw new Error('no session cookie');
  if (!session.httpOnly || session.sameSite !== 'Strict') throw new Error(`cookie flags: ${JSON.stringify(session)}`);
  const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }));
  if (stored.includes(session.value)) throw new Error('the session token is readable by page scripts');
  const readable = await page.evaluate(() => document.cookie);
  if (readable.includes('vx_session')) throw new Error('document.cookie exposes the session');
});

await step('session recovers automatically when the connection returns during startup', async () => {
  const me = `${BASE}/v1/me`;
  simulatingOutage = true;
  await page.route(me, (route) => route.fulfill({ status: 503, body: 'Service unavailable' }));
  try {
    await page.reload();
    await page.getByText('Нет связи с VeltriX', { exact: true }).waitFor({ timeout: 15_000 });
    await shot('session-offline-desktop');
  } finally {
    await page.unroute(me);
    simulatingOutage = false;
  }
  await page.getByText('Нет связи с VeltriX', { exact: true }).waitFor({ state: 'hidden', timeout: 15_000 });
  await page.getByRole('link', { name: 'Активы', exact: true }).waitFor({ timeout: 15_000 });
});

await step('CoinGecko outage preserves the balance, shortcuts and trading pairs', async () => {
  const market = '**/v1/cg/**';
  simulatingOutage = true;
  await page.route(market, (route) => route.fulfill({ status: 503, json: { ok: false, error: { code: 'COINGECKO_UNAVAILABLE' } } }));
  try {
    await page.reload();
    await text('Пары для практики').waitFor({ timeout: 15_000 });
    await page.getByRole('button', { name: /BTC\/USDT.*DEMO/ }).waitFor({ timeout: 15_000 });
    await text('Демо-счёт').waitFor({ timeout: 15_000 });
    await page.getByRole('button', { name: 'Конвертер', exact: true }).waitFor({ timeout: 15_000 });
    await shot('market-offline-desktop');
    await page.getByRole('link', { name: 'Рынки', exact: true }).click();
    await page.getByPlaceholder('Поиск торговой пары').fill('ETH');
    await page.getByRole('button', { name: /ETH\/USDT/ }).click();
    await page.waitForURL((url) => url.pathname === '/trade' && url.searchParams.get('symbol') === 'ETHUSDT' && url.searchParams.get('mode') === 'demo');
  } finally {
    await page.unroute(market);
    simulatingOutage = false;
  }
  await page.goto(BASE);
});

await step('desktop layout: sidebar with five primary sections and a two-column dashboard', async () => {
  const navigation = page.getByRole('navigation');
  const sections = [
    ['VeltriX — главная', '/'], ['Главная', '/'], ['Рынки', '/markets'],
    ['Торговля', '/trade'], ['Активы', '/assets'], [/^Сервисы/, '/services'],
  ];
  for (const [name, path] of sections) {
    const link = navigation.getByRole('link', { name, exact: true });
    const hasDestination = await link.evaluate((node, expected) =>
      node instanceof HTMLAnchorElement && node.hasAttribute('href') && new URL(node.href).pathname === expected, path);
    if (!hasDestination) throw new Error(`Sidebar link has no browser destination: ${path}`);
  }
  const home = navigation.getByRole('link', { name: 'Главная', exact: true });
  const markets = navigation.getByRole('link', { name: 'Рынки', exact: true });
  if (await home.getAttribute('aria-current') !== 'page') throw new Error('Sidebar does not announce Home as the current page');
  await markets.press('Enter');
  await page.waitForURL((url) => url.pathname === '/markets');
  await markets.and(navigation.locator('[aria-current="page"]')).waitFor();
  if (await home.getAttribute('aria-current') !== null) throw new Error('Sidebar announces more than one current page');
  await navigation.getByRole('link', { name: 'VeltriX — главная', exact: true }).press('Enter');
  await page.waitForURL((url) => url.pathname === '/');
  await text('КАПИТАЛИЗАЦИЯ РЫНКА').waitFor({ timeout: 15_000 });
  await page.waitForTimeout(800);
  await shot('02-dashboard-desktop');
  const history = page.getByRole('tablist', { name: 'Период истории стоимости' });
  const reply = page.waitForResponse((response) => response.url().includes('/portfolio/history') && response.url().includes('days=7') && response.ok());
  await history.getByRole('tab', { name: '7 дней' }).click();
  await reply;
});

await step('search finds settings and assets while financial products remain closed', async () => {
  await page.getByRole('link', { name: /^Сервисы/ }).click();
  const search = page.getByRole('textbox', { name: 'Глобальный поиск' });
  await search.fill('bitcoin');
  await page.getByRole('button', { name: 'Bitcoin', exact: true }).click();
  await page.waitForURL((url) => url.pathname === '/coin/bitcoin');
  const navigation = page.getByRole('navigation');
  await navigation.getByRole('link', { name: 'Рынки', exact: true })
    .and(navigation.locator('[aria-current="location"]')).waitFor();
  await page.getByRole('link', { name: /^Сервисы/ }).click();
  await search.fill('P2P');
  await page.getByText('Недоступно', { exact: true }).waitFor();
  if (await page.getByRole('button', { name: 'P2P', exact: true }).count()) throw new Error('Closed P2P is actionable');
  await shot('services-closed');
  await search.fill('настройки');
  await page.getByRole('button', { name: 'Настройки', exact: true }).click();
  await page.waitForURL((url) => url.pathname === '/settings');
  await page.getByRole('link', { name: 'Главная', exact: true }).click();
});

await step('home remembers the market movers preference after reload', async () => {
  const preference = page.getByRole('button', { name: 'Лидеры роста и падения', exact: true });
  const leaders = page.getByText('Лидеры роста', { exact: true }).filter({ visible: true });
  await leaders.waitFor();
  await preference.click();
  await leaders.waitFor({ state: 'hidden' });
  await page.reload();
  await preference.waitFor();
  if (await leaders.count()) throw new Error('Hidden movers returned after reload');
  await preference.click();
  await leaders.waitFor();
});

await step('VeltriX spot, futures and asset screens keep native operations separate from practice', async () => {
  const requests = [];
  const record = (request) => {
    if (/^\/v1\/(?:market|demo|live)\//.test(new URL(request.url()).pathname)) requests.push(request.url());
  };
  await page.getByRole('link', { name: 'Торговля', exact: true }).click();
  await page.getByRole('heading', { name: 'Спот VeltriX' }).waitFor({ timeout: 15_000 });
  await page.getByRole('button', { name: 'Bitcoin', exact: true }).waitFor();
  await shot('VeltriX-Spot-desktop');
  page.on('request', record);
  try {
    await page.getByRole('tab', { name: 'Фьючерсы', exact: true }).click();
    await page.getByRole('heading', { name: 'Фьючерсы VeltriX' }).waitFor({ timeout: 15_000 });
    await page.getByText('Справочные цены', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Bitcoin', exact: true }).waitFor();
    await shot('VeltriX-Futures-Web');
    await page.getByRole('link', { name: 'Активы', exact: true }).click();
    await page.getByRole('heading', { name: 'Активы VeltriX' }).waitFor({ timeout: 15_000 });
    if (await page.getByRole('button', { name: /Пополнить|Вывести|Перевести/ }).count()) throw new Error('A financial operation is offered before backend activation');
    if (requests.length !== 0) throw new Error('An inactive native screen started a market or demo account request');
    await shot('VeltriX-Assets-Web');
  } finally {
    page.off('request', record);
  }
  await page.getByRole('link', { name: 'Торговля', exact: true }).click();
  await page.getByRole('button', { name: 'Bitcoin', exact: true }).click();
  await page.waitForURL('**/coin/bitcoin');
  await page.goto(BASE);
});

await step('combined backend: native market availability, outage and recovery without demo fallback', async () => {
  const endpoint = `${BASE}/v1/exchange/availability`;
  const readAvailability = () => page.waitForResponse((response) =>
    response.url() === endpoint && response.request().method() === 'GET' && response.ok());
  const watchedRequests = [];
  const collect = (request) => {
    const path = new URL(request.url()).pathname;
    if (/^\/v1\/(?:market|demo|live|exchange|portfolio)\b/.test(path) && request.url() !== endpoint) {
      watchedRequests.push(`${request.method()} ${path}`);
    }
  };
  try {
    await page.getByRole('link', { name: 'Рынки', exact: true }).click();
    const lookup = readAvailability();
    await page.getByRole('tab', { name: 'Рынки VeltriX' }).click();
    const { ok, data } = await (await lookup).json();
    if (ok !== true || data?.version !== 1 || data.capabilities?.spot?.state !== 'CLOSED') {
      throw new Error('Expected the combined backend to report a closed Spot market through availability v1');
    }
    const ownMarkets = page.getByTestId('own-markets');
    await ownMarkets.getByRole('button', { name: 'Спот', exact: true }).getByText('Закрыто', { exact: true }).waitFor();
    if (await ownMarkets.getByText('Bitcoin', { exact: true }).count()) throw new Error('Reference quote leaked into the own-market list');

    page.on('request', collect);
    await ownMarkets.getByRole('button', { name: 'Спот', exact: true }).click();
    const spotHeading = page.getByRole('heading', { name: 'Спот VeltriX', exact: true });
    await spotHeading.locator('..').getByText('Закрыто', { exact: true }).waitFor();
    await page.route(endpoint, (route) => route.fulfill({ status: 503, body: 'Unavailable' }));
    simulatingOutage = true;
    await page.getByRole('link', { name: 'Активы', exact: true }).click();
    const retry = page.getByRole('button', { name: 'Повторить проверку статуса' });
    await retry.waitFor();
    const funding = page.getByText('Основной счёт', { exact: true }).locator('..');
    await funding.getByText('Статус недоступен', { exact: true }).waitFor();
    await page.unroute(endpoint);
    simulatingOutage = false;
    const recovery = readAvailability();
    await retry.click();
    await recovery;
    await funding.getByText('Закрыто', { exact: true }).waitFor();
    await retry.waitFor({ state: 'hidden' });
    if (watchedRequests.length > 0) {
      throw new Error(`Native availability triggered a fallback or extra exchange request: ${watchedRequests.join(', ')}`);
    }
    await shot('VeltriX-Own-Exchange-Recovered');
  } finally {
    page.off('request', collect);
    await page.unroute(endpoint);
    simulatingOutage = false;
    await page.getByRole('link', { name: 'Рынки', exact: true }).click();
    await page.getByRole('tab', { name: 'Справочные цены' }).click();
  }
});

await step('terminal on desktop: chart, order book and order panel side by side', async () => {
  await page.getByRole('link', { name: 'Торговля', exact: true }).click();
  await page.getByRole('button', { name: 'Открыть спот DEMO', exact: true }).click();
  await text('LIVE').waitFor({ timeout: 20_000 });
  await text('цены биржи без спреда VeltriX').waitFor({ timeout: 15_000 });
  await page.getByRole('tab', { name: 'Стакан', exact: true }).waitFor();
  const chart = await page.getByText('Количество, BTC').first().boundingBox();
  const book = await page.getByRole('tab', { name: 'Стакан', exact: true }).boundingBox();
  if (chart === null || book === null || !(chart.x > book.x + 300)) throw new Error(`order panel is not to the right of the market: form x=${chart?.x}, book x=${book?.x}`);
  await page.waitForTimeout(800);
  await shot('03-terminal-desktop');
});

await step('terminal Lite keeps the order form and opens the full chart; Pro restores the order book', async () => {
  const selector = page.getByRole('tablist', { name: 'Режим терминала' });
  await selector.getByRole('tab', { name: 'Lite' }).click();
  await page.getByText('Новая заявка', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'График на весь экран', exact: true }).click();
  await page.getByRole('button', { name: 'Закрыть полноэкранный график', exact: true }).click();
  await selector.getByRole('tab', { name: 'Pro' }).click();
  await page.getByText('Стакан', { exact: true }).first().waitFor();
});

await step('market order with the site dialog (react-native-web has no Alert) → filled, balance changes', async () => {
  await page.getByLabel('Количество, BTC').fill('0.002');
  await page.getByRole('button', { name: 'Купить BTC' }).click();
  const dialog = page.getByRole('alertdialog');
  await dialog.waitFor({ timeout: 5_000 });
  await shot('04-confirm-dialog');
  await dialog.getByRole('button', { name: 'Купить' }).click();
  await text('Исполнена').waitFor({ timeout: 15_000 });
});

await step('limit order: reserve, open list, Esc closes the cancel dialog without cancelling, then cancel', async () => {
  await page.getByRole('tab', { name: 'Лимит', exact: true }).click();
  await page.getByLabel('Цена, USDT').fill('59000');
  await page.getByLabel('Количество, BTC').fill('0.001');
  await page.getByRole('button', { name: 'Выставить: покупка BTC' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Купить' }).click();
  await page.getByRole('button', { name: /Отменить заявку: покупка/ }).waitFor({ timeout: 15_000 });
  await text('В резерве заявок: 59,059 USDT').waitFor();
  await page.getByRole('button', { name: /Отменить заявку: покупка/ }).click();
  await page.getByRole('alertdialog').waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('alertdialog').waitFor({ state: 'detached' });
  await page.getByRole('button', { name: /Отменить заявку: покупка/ }).waitFor();
  await shot('05-limit-open-desktop');
  await page.getByRole('button', { name: /Отменить заявку: покупка/ }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Отменить заявку' }).click();
  await page.getByRole('button', { name: /Отменить заявку: покупка/ }).waitFor({ state: 'detached', timeout: 15_000 });
});

await step('portfolio, markets, history from the same account', async () => {
  await page.getByRole('link', { name: 'Активы', exact: true }).click();
  await page.getByRole('button', { name: 'Открыть демо-портфель' }).click();
  await text('Стоимость демо-счёта').waitFor({ timeout: 15_000 });
  await text('BTC').waitFor();
  await page.waitForTimeout(600);
  await shot('06-portfolio-desktop');
  await page.getByRole('link', { name: 'Рынки', exact: true }).click();
  await text('Ethereum').waitFor({ timeout: 15_000 });
  await text('Диапазон 24ч').waitFor();
  await page.waitForTimeout(600);
  await shot('07-markets-desktop');
});

await step('market watchlist: save without opening the coin, filter and restore after reload', async () => {
  await page.goto(`${BASE}/markets`);
  const add = page.getByRole('button', { name: 'Добавить в избранное: Bitcoin', exact: true });
  const remove = page.getByRole('button', { name: 'Убрать из избранного: Bitcoin', exact: true });
  const watchlist = page.getByRole('button', { name: 'Категория: Избранное', exact: true });
  const save = page.waitForResponse((res) =>
    res.url().endsWith('/v1/watchlist') && res.request().method() === 'POST' && res.ok());
  await add.click();
  await save;
  await page.waitForURL('**/markets');
  await watchlist.click();
  await remove.waitFor();
  if (await page.getByRole('button', { name: 'Добавить в избранное: Ethereum', exact: true }).count()) {
    throw new Error('Untracked asset appears in the watchlist');
  }
  await shot('VeltriX-Watchlist-desktop');
  await page.reload();
  await watchlist.click();
  await remove.waitFor();
  const unsave = page.waitForResponse((res) =>
    res.url().endsWith('/v1/watchlist/bitcoin') && res.request().method() === 'DELETE' && res.ok());
  await remove.click();
  await unsave;
  await page.getByText('В избранном пока пусто', { exact: true }).waitFor();
});

await step('converter and price alerts open on the site', async () => {
  await page.goto(`${BASE}/converter`);
  await text('USD').waitFor({ timeout: 15_000 });
  await page.goto(`${BASE}/price-alerts`);
  await page.getByText(/оповещени/i).first().waitFor({ timeout: 15_000 });
  await shot('08-alerts-desktop');
});

await step('the same account works in the Android app: token sign-in sees the site\'s orders', async () => {
  const login = await fetch(`${BASE}/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-veltrix-client': 'VeltriX android' }, body: JSON.stringify({ email, password }) });
  const token = (await login.json()).data.session.token;
  if (token === 'cookie') throw new Error('the app got a cookie marker instead of a token');
  const orders = await (await fetch(`${BASE}/v1/demo/orders`, { headers: { authorization: `Bearer ${token}` } })).json();
  if (orders.data.items.length < 2) throw new Error(`expected the site's orders, got ${orders.data.items.length}`);
});

await step('a deep link reloads into the same signed-in page (session survives reload)', async () => {
  await page.goto(`${BASE}/trade?mode=demo`);
  await text('LIVE').waitFor({ timeout: 20_000 });
});

await step('Phase 11 on the desktop terminal: panels are toggled, the layout changes and is remembered after a reload; stop order types are in the form', async () => {
  const button = (name) => page.getByRole('button', { name, exact: false }).first();
  await button('Настроить панели терминала').click();
  await button('Глубина рынка: скрыто').click();
  await page.getByLabel(/^Глубина рынка: на покупку/).first().waitFor({ timeout: 15_000 });
  await button('Стакан и сделки: показано').click();
  await page.getByRole('tab', { name: 'Стакан', exact: true }).waitFor({ state: 'detached', timeout: 10_000 });
  await button('Форма заявки слева: выключено').click();
  const form = await page.getByText('Количество, BTC').first().boundingBox();
  const depth = await page.getByLabel(/^Глубина рынка: на покупку/).first().boundingBox();
  if (form === null || depth === null || !(form.x < depth.x)) throw new Error(`the order form did not move to the left: form x=${form?.x}, depth x=${depth?.x}`);
  await page.waitForTimeout(600);
  await shot('09-terminal-panels-desktop');
  await page.reload();
  await page.getByLabel(/^Глубина рынка: на покупку/).first().waitFor({ timeout: 20_000 });
  if ((await page.getByRole('tab', { name: 'Стакан', exact: true }).count()) !== 0) throw new Error('the hidden order book came back after a reload');
  await button('Настроить панели терминала').click();
  await button('Вернуть панели по умолчанию').click();
  await page.getByRole('tab', { name: 'Стакан', exact: true }).waitFor({ timeout: 10_000 });
  await page.getByLabel(/^Глубина рынка: на покупку/).first().waitFor({ state: 'detached', timeout: 10_000 });
  await button('Настроить панели терминала').click();
  // Conditional orders in the same form.
  await page.getByRole('tab', { name: 'Стоп', exact: true }).click();
  await page.getByText(/Стоп-лосс|Стоп-маркет/).first().waitFor({ timeout: 10_000 });
  await page.getByText(/OCO/).first().waitFor();
});

await step('Phase 12 on the desktop terminal: the «Источники цен» panel — execution feed and three venues for comparison', async () => {
  const button = (name) => page.getByRole('button', { name, exact: false }).first();
  await page.goto(`${BASE}/trade?mode=demo`);
  await button('Настроить панели терминала').click();
  await button('Источники цен: скрыто').click();
  await page.getByText('Цена сходится с другими биржами').first().waitFor({ timeout: 20_000 });
  for (const venue of ['OKX', 'Kraken', 'Coinbase']) await page.getByLabel(new RegExp(`^${venue}, для сравнения: На связи, покупка`)).first().waitFor({ timeout: 15_000 });
  await page.getByLabel(/Bybit, источник исполнения: На связи/).first().waitFor();
  await page.getByText(/VeltriX на них не торгует/).first().waitFor();
  await page.getByText('Цена сходится с другими биржами').first().scrollIntoViewIfNeeded();
  await page.waitForTimeout(500);
  await shot('12-price-sources-desktop');
  await button('Вернуть панели по умолчанию').click();
  await button('Настроить панели терминала').click();
});

await step('Phase 11 pages on the site: analytics from the server ledger, trade journal with the fills of this account', async () => {
  await page.goto(`${BASE}/analytics`);
  await page.getByText(/Реализованн/i).first().waitFor({ timeout: 20_000 });
  await page.waitForTimeout(600);
  await shot('10-analytics-desktop');
  await page.goto(`${BASE}/journal`);
  await page.getByText(/BTC\/USDT|BTCUSDT/).first().waitFor({ timeout: 20_000 });
  await page.waitForTimeout(600);
  await shot('11-journal-desktop');
});

await step('sign out clears the cookie; the landing is back', async () => {
  await page.goto(`${BASE}/`);
  await page.getByRole('link', { name: /^Сервисы/ }).click();
  await page.getByRole('button', { name: 'Профиль', exact: true }).click();
  await page.getByRole('heading', { name: 'Профиль', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Уведомления', exact: true }).waitFor();
  await shot('VeltriX-Profile-desktop');
  await page.getByRole('button', { name: /Выйти/ }).first().click();
  const dialog = page.getByRole('alertdialog');
  if (await dialog.isVisible().catch(() => false)) await dialog.getByRole('button', { name: /Выйти/ }).last().click();
  await text('Рынок и торговля.').waitFor({ timeout: 15_000 });
  const cookies = await desktop.cookies(BASE);
  if (cookies.some((c) => c.name === 'vx_session' && c.value !== '')) throw new Error('cookie still set after sign-out');
});
await desktop.close();

// ------------------------------------------------------------------ tablet and phone
for (const [label, viewport] of [
  ['tablet', { width: 820, height: 1180 }],
  ['phone', { width: 390, height: 844 }],
]) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1, locale: 'ru-RU', hasTouch: label === 'phone', isMobile: label === 'phone' });
  const p = await ctx.newPage();
  const layoutName = label === 'phone' ? 'Mobile' : 'Tablet';
  const capture = (name) => p.screenshot({ path: join(screens, `VeltriX-${name}-${layoutName}.png`) });
  watch(p, label);
  await step(`${label} ${viewport.width}×${viewport.height}: landing, sign-in, bottom tabs, terminal in one column, no horizontal overflow`, async () => {
    await p.goto(`${BASE}/`);
    await p.getByText('Рынок и торговля.').first().waitFor({ timeout: 20_000 });
    await p.screenshot({ path: join(screens, `10-landing-${label}.png`) });
    await p.getByRole('button', { name: 'У меня есть аккаунт' }).click();
    await p.getByLabel('Почта').fill(email);
    await p.getByLabel('Пароль', { exact: true }).fill(password);
    await p.getByRole('button', { name: 'Войти', exact: true }).last().click();
    await p.getByRole('heading', { name: /^Демо-счёт \(/ }).waitFor({ timeout: 20_000 });
    await capture('Home');
    await p.getByRole('tab', { name: 'Рынки' }).click();
    await p.getByRole('button', { name: 'Добавить в избранное: Bitcoin', exact: true }).waitFor();
    await capture('Market');
    await p.getByRole('tab', { name: 'Главная' }).click();
    if (label === 'phone') {
      const market = '**/v1/cg/**';
      simulatingOutage = true;
      await p.route(market, (route) => route.fulfill({ status: 503, json: { ok: false, error: { code: 'COINGECKO_UNAVAILABLE' } } }));
      try {
        await p.reload();
        await p.getByRole('button', { name: 'Торговля', exact: true }).waitFor({ timeout: 15_000 });
        await p.getByRole('button', { name: 'Конвертер', exact: true }).waitFor({ timeout: 15_000 });
        const shortcut = p.getByRole('button', { name: 'Оповещения', exact: true });
        const pairHeading = p.getByRole('heading', { name: 'Пары для практики', exact: true });
        await pairHeading.waitFor({ timeout: 15_000 });
        const unblocked = await shortcut.evaluate((button) => {
          const box = button.getBoundingClientRect();
          return button.contains(document.elementFromPoint(box.x + box.width / 2, box.bottom - 4));
        });
        if (!unblocked) throw new Error('The market panel covers a home shortcut');
        await p.getByRole('button', { name: /BTC\/USDT.*DEMO/ }).waitFor({ timeout: 15_000 });
        await p.screenshot({ path: join(screens, 'VeltriX-Home-Mobile-Offline.png') });
        await p.getByRole('tab', { name: 'Рынки' }).click();
        await p.getByRole('button', { name: /SOL\/USDT.*DEMO/ }).waitFor({ timeout: 15_000 });
        await p.screenshot({ path: join(screens, 'VeltriX-Market-Mobile-Offline.png') });
      } finally {
        await p.unroute(market);
        simulatingOutage = false;
      }
      await p.getByRole('tab', { name: 'Главная' }).click();
      await p.getByRole('button', { name: 'Поддержка', exact: true }).click();
      await p.getByRole('tab', { name: 'Справка' }).waitFor({ timeout: 15_000 });
      if (await p.getByRole('tab', { name: 'AI Support' }).count()) throw new Error('Disconnected AI tab is visible');
      await p.getByRole('tab', { name: 'Обращения' }).click();
      await p.getByLabel('Кратко').fill('Проверка поддержки');
      await p.getByLabel('Что случилось').fill('Не удаётся открыть историю операций.');
      await p.getByRole('button', { name: 'Отправить', exact: true }).click();
      await p.getByText('Обращение передано в поддержку', { exact: true }).waitFor({ timeout: 15_000 });
      await p.screenshot({ path: join(screens, 'VeltriX-Support-Mobile.png') });
      await p.getByRole('button', { name: 'Назад', exact: true }).click();
    }
    await p.getByRole('tab', { name: 'Активы' }).click();
    await p.getByRole('heading', { name: 'Активы VeltriX' }).waitFor();
    await p.getByRole('button', { name: 'Открыть демо-портфель', exact: true }).waitFor();
    await capture('Assets');
    await p.getByRole('tab', { name: /^Сервисы/ }).click();
    await p.getByRole('button', { name: 'Профиль', exact: true }).click();
    await p.getByRole('heading', { name: 'Профиль', exact: true }).waitFor();
    await p.getByRole('button', { name: 'Уведомления', exact: true }).waitFor();
    await capture('Profile');
    if (label === 'phone') {
      await p.getByRole('button', { name: 'Изменить имя', exact: true }).click();
      const profileName = p.getByLabel('Имя', { exact: true });
      await profileName.waitFor();
      if (!(await profileName.evaluate(node => {
        const bounds = node.getBoundingClientRect();
        return bounds.top >= 0 && bounds.bottom <= window.innerHeight;
      }))) throw new Error('Profile editor opened outside the viewport');
      await p.getByRole('button', { name: 'Отмена', exact: true }).click();
      await profileName.waitFor({ state: 'hidden' });
    }
    await p.getByRole('tab', { name: 'Торговля' }).click();
    await p.getByRole('heading', { name: 'Спот VeltriX' }).waitFor({ timeout: 15_000 });
    await p.screenshot({ path: join(screens, `VeltriX-Spot-${label}.png`) });
    await p.getByRole('button', { name: 'Открыть спот DEMO', exact: true }).click();
    await p.getByText('LIVE', { exact: true }).first().waitFor({ timeout: 20_000 });
    await p.waitForTimeout(800);
    const overflow = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    if (overflow > 1) throw new Error(`horizontal overflow ${overflow}px`);
    const tabs = await p.getByRole('tab', { name: 'Активы' }).boundingBox();
    if (tabs === null || tabs.y < viewport.height - 120) throw new Error(`tabs are not at the bottom (y=${tabs?.y})`);
    await p.screenshot({ path: join(screens, `11-terminal-${label}.png`) });
    if (label === 'phone') {
      await p.setViewportSize({ width: 320, height: 640 });
      await p.getByRole('button', { name: 'График на весь экран', exact: true }).click();
      const closeChart = p.getByRole('button', { name: 'Закрыть полноэкранный график', exact: true });
      await closeChart.waitFor();
      await p.screenshot({ path: join(screens, '13-full-chart-320.png') });
      await closeChart.click();
      await p.getByRole('tab', { name: 'Lite', exact: true }).click();
      await p.getByRole('button', { name: 'График на весь экран', exact: true }).click();
      await closeChart.click();
      const narrowOverflow = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      if (narrowOverflow > 1) throw new Error(`terminal overflows at 320px by ${narrowOverflow}px`);
    }
  });
  await ctx.close();
}

await browser.close();
backend.kill('SIGTERM');
if (pageErrors.length > 0) {
  failed = true;
  console.log('Page errors:');
  for (const e of [...new Set(pageErrors)].slice(0, 20)) console.log(`  ${e}`);
}
const passed = results.filter((r) => r.includes('✔')).length;
console.log(`${passed}/${results.length} website steps passed`);
process.exit(failed || passed === 0 ? 1 : 0);
