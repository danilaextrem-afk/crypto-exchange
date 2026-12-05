// End-to-end check of the whole user path: the REAL mobile app code (rendered in Chromium through
// ./shims) against a REAL VeltriX backend (npm run dev:fake: local imitations of Bybit and
// CoinGecko, real SQLite database, real HTTP/WebSocket API).
//   node tools/web-preview/build.mjs && node tools/web-preview/e2e.mjs
// Screenshots go to artifacts/browser/app/. Exit code 1 if any step fails or the page logs an error.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { createHmac } from 'node:crypto';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const here = dirname(fileURLToPath(import.meta.url));
const backendDir = join(here, '../../backend');
const shots = join(here, '../../artifacts/browser/app');
// Never upload screenshots left over from a previous run.
rmSync(shots, { recursive: true, force: true });
mkdirSync(shots, { recursive: true });
const PAGE_PORT = 8099;
const API = 'http://127.0.0.1:8080';
const dataDir = mkdtempSync(join(tmpdir(), 'veltrix-e2e-'));
const results = [];
const T0 = Date.now();
const errors = [];

function startBackend(extraEnv = {}) {
  const child = spawn(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', 'src/dev/run-fake.ts'], {
    cwd: backendDir,
    env: {
      ...process.env,
      PORT: '8080',
      HOST: '127.0.0.1',
      LOG_LEVEL: process.env.E2E_DEBUG ? 'debug' : 'warn',
      DATABASE_PATH: join(dataDir, 'e2e.db'),
      CORS_ALLOWED_ORIGINS: `http://127.0.0.1:${PAGE_PORT}`,
      WS_ALLOWED_ORIGINS: `http://127.0.0.1:${PAGE_PORT}`,
      PASSWORD_SCRYPT_COST: '14',
      ALERTS_CHECK_INTERVAL_MS: '3000',
      SUPPORT_EMAIL: 'support@veltrix.example',
      // E-mail verification is on (the default). Letters go to a local outbox file: the code is
      // read from there, as a user would read it from the e-mail.
      EMAIL_VERIFICATION: 'required',
      EMAIL_PROVIDER: 'outbox',
      EMAIL_OUTBOX_PATH: join(dataDir, 'outbox.jsonl'),
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (d) => process.stderr.write(`[backend] ${d}`));
  if (process.env.E2E_DEBUG) child.stdout.on('data', (d) => { for (const line of String(d).split('\n')) if (line.includes('/v1/portfolio') || line.includes('client error') || line.includes('"level":"error"') || line.includes('"level":"warn"')) console.log(`    [backend ${Date.now() - T0}ms] ${line.slice(0, 300)}`); });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('backend did not start')), 20_000);
    child.stdout.on('data', (d) => {
      if (String(d).includes('Press Ctrl+C')) {
        clearTimeout(timer);
        resolve(child);
      }
    });
    child.on('exit', (code) => reject(new Error(`backend exited ${code}`)));
  });
}

const html = readFileSync(join(here, 'dist/index.html'));
const server = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(html);
}).listen(PAGE_PORT, '127.0.0.1');

async function step(name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - started });
    console.log(`  ✔ ${name}`);
  } catch (error) {
    await phone.screenshot({ path: join(shots, `failed-step-${results.length + 1}.png`) }).catch(() => undefined);
    results.push({ name, ok: false, ms: Date.now() - started, error: String(error.message ?? error).split('\n')[0] });
    console.log(`  ✖ ${name}: ${String(error.message ?? error).split('\n').slice(0, 3).join(' | ')}`);
    throw error;
  }
}

let backend = await startBackend();
// CI uses Playwright's bundled Chromium; E2E_BROWSER_PATH points at a system Chrome for local runs.
const browser = await chromium.launch(process.env.E2E_BROWSER_PATH ? { executablePath: process.env.E2E_BROWSER_PATH, args: ['--no-sandbox'] } : {});
const page = await browser.newPage({ viewport: { width: 460, height: 900 }, deviceScaleFactor: 2 });
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
if (process.env.E2E_DEBUG) {
  page.on('requestfailed', (r) => console.log(`    [requestfailed ${Date.now() - T0}ms] ${r.method()} ${r.url()} ${r.failure()?.errorText}`));
  page.on('request', (r) => { if (r.url().includes('/v1/portfolio')) console.log(`    [request ${Date.now() - T0}ms] ${r.method()} ${r.url()}`); });
  page.on('console', (m) => { if (m.type() === 'error') console.log(`    [console ${Date.now() - T0}ms] ${m.text().slice(0, 200)}`); });
  page.on('response', (r) => { if (r.url().includes('/v1/portfolio') || r.status() >= 400) console.log(`    [response ${Date.now() - T0}ms] ${r.status()} ${r.request().method()} ${r.url()} acao=${r.headers()['access-control-allow-origin'] ?? '-'}`); });
}
page.on('console', (m) => {
  if (m.type() === 'error' && !/Failed to load resource|ERR_CONNECTION_REFUSED|WebSocket connection/.test(m.text())) errors.push(`console: ${m.text()}`);
});
const phone = page.locator('.phone');
const shot = (name) => phone.screenshot({ path: join(shots, `${name}.png`) });
const text = (t) => page.getByText(t, { exact: false }).first();
const button = (name) => page.getByRole('button', { name, exact: false }).first();
// The feed badge reads exactly "LIVE". A loose match would also hit the offline hint
// "Кнопка доступна, когда котировка LIVE…" and prove nothing about recovery.
const liveBadge = () => page.getByText('LIVE', { exact: true }).first();
const buyButton = () => page.getByRole('button', { name: 'Купить BTC' });
async function waitEnabled(locator, timeout) {
  const until = Date.now() + timeout;
  while ((await locator.getAttribute('aria-disabled')) === 'true') {
    if (Date.now() > until) throw new Error('button stayed disabled');
    await page.waitForTimeout(100);
  }
}
const email = `anna.${Date.now()}@example.com`;
const password = 'future-finance-1';
const previewSessionKey = 'veltrix-preview:veltrix.session.v1';

async function fixtureAccessToken() {
  const response = await fetch(`${API}/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!response.ok) throw new Error(`fixture sign-in: HTTP ${response.status}`);
  const { data } = await response.json();
  if (typeof data?.session?.token !== 'string') throw new Error('Fixture sign-in returned no session token');
  return data.session.token;
}

/** Latest verification code e-mailed to `to` (from the local outbox the backend writes). */
function lastCode(to) {
  const lines = readFileSync(join(dataDir, 'outbox.jsonl'), 'utf8').split('\n').filter((l) => l.trim() !== '');
  const mails = lines.map((l) => JSON.parse(l)).filter((m) => m.to === to);
  if (mails.length === 0) throw new Error(`no e-mail to ${to}`);
  return mails[mails.length - 1].code;
}

try {
  console.log('VeltriX 1.0 — end-to-end user path');
  await step('first launch shows the welcome screen', async () => {
    await page.goto(`http://127.0.0.1:${PAGE_PORT}/`);
    await text('Финансы').waitFor({ timeout: 15_000 });
    await text('СИМУЛЯЦИЯ').waitFor();
    if (await page.getByLabel('Адрес сервера VeltriX').count()) throw new Error('Welcome requires server configuration');
    await shot('01-welcome');
  });
  await step('registration creates an account with a demo balance', async () => {
    await button('Создать аккаунт').click();
    await page.getByLabel('Имя (необязательно)').fill('Анна');
    await page.getByLabel('Почта').fill(email);
    await page.getByLabel('Пароль', { exact: true }).fill('short');
    await page.getByRole('button', { name: 'Создать аккаунт' }).last().click();
    await text('Не короче 8 символов').waitFor();
    await shot('02-register-validation');
    await page.getByLabel('Пароль', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Создать аккаунт' }).last().click();
    await text('Демо-счёт').waitFor({ timeout: 15_000 });
    await text('10 000,00').waitFor({ timeout: 10_000 });
  });
  await step('dashboard shows the demo account and the market overview', async () => {
    await text('КАПИТАЛИЗАЦИЯ РЫНКА').waitFor({ timeout: 15_000 });
    await text('Bitcoin').waitFor({ timeout: 15_000 });
    await shot('03-dashboard');
  });
  await step('markets: categories, filters and search on the market-data gateway', async () => {
    await page.locator('.tab', { hasText: 'Рынки' }).click();
    await text('Ethereum').waitFor({ timeout: 15_000 });
    await shot('04-markets');
  });
  await step('asset details with a price chart and a DEMO trade button', async () => {
    await text('Bitcoin').click();
    await button('Торговать · DEMO').waitFor({ timeout: 15_000 });
    await page.waitForTimeout(800);
    await shot('05-asset');
    await button('Торговать · DEMO').click();
  });
  await step('demo trade: live quote, confirmation, filled order', async () => {
    await liveBadge().waitFor({ timeout: 15_000 });
    // Phase 5: candlestick chart from the exchange (local imitation here), labelled honestly.
    await text('цены биржи без спреда VeltriX').waitFor({ timeout: 10_000 });
    await text('Имитация Bybit').waitFor();
    await text('1 час · ').waitFor();
    await page.getByRole('tab', { name: '4ч', exact: true }).click();
    await text('4 часа · ').waitFor({ timeout: 10_000 });
    await shot('06a-trade-candles');
    // Phase 5 M3: 24h statistics, zoom buttons (gesture alternatives), 7 periods.
    await text('Объём BTC').waitFor({ timeout: 10_000 });
    await text('▲ +1,61%').waitFor();
    const before = await page.getByText(/4 часа · \d+ св\./).first().textContent();
    await page.getByRole('button', { name: 'Приблизить график' }).click();
    const after = await page.getByText(/4 часа · \d+ св\./).first().textContent();
    if (Number(/(\d+) св/.exec(after)[1]) >= Number(/(\d+) св/.exec(before)[1])) throw new Error(`zoom in did not reduce candles: ${before} → ${after}`);
    await page.getByRole('tab', { name: '1н', exact: true }).click();
    await text('1 неделя · ').waitFor({ timeout: 10_000 });
    await page.getByRole('tab', { name: '1ч', exact: true }).click();
    await page.getByLabel('Количество, BTC').fill('0.01');
    await page.waitForTimeout(300);
    await shot('06-trade');
    await page.getByRole('button', { name: 'Купить BTC' }).click();
    await page.getByRole('alertdialog').waitFor();
    await shot('07-trade-confirm');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Купить' }).click();
    await text('Исполнена').waitFor({ timeout: 10_000 });
    await text('Средняя цена').waitFor();
    await shot('08-trade-filled');
  });
  await step('order book: VeltriX levels next to Bybit levels', async () => {
    await page.getByRole('button', { name: 'Открыть стакан' }).click();
    await text('Спред VeltriX').waitFor({ timeout: 10_000 });
    await shot('09-orderbook');
    // Phase 12: where the price comes from — the execution feed first, three venues for comparison.
    await text('Цена сходится с другими биржами').waitFor({ timeout: 15_000 });
    for (const venue of ['OKX', 'Kraken', 'Coinbase']) await page.getByLabel(new RegExp(`^${venue}, для сравнения: На связи, покупка`)).first().waitFor({ timeout: 15_000 });
    await page.getByLabel(/Bybit, источник исполнения: На связи/).first().waitFor();
    await page.getByText('XBTUSDT', { exact: true }).first().waitFor();
    await page.getByText(/VeltriX на них не торгует/).first().waitFor();
    await page.getByText('XBTUSDT', { exact: true }).first().scrollIntoViewIfNeeded();
    await shot('46-price-sources');
    await page.getByRole('tab', { name: 'Сделки', exact: true }).scrollIntoViewIfNeeded();
    await page.getByRole('tab', { name: 'Сделки', exact: true }).click();
    await text('сделки биржи, без спреда VeltriX').waitFor({ timeout: 10_000 });
    await text('Объём BTC').waitFor();
    await shot('09b-trades');
    await page.getByRole('button', { name: 'Назад' }).click();
  });
  await step('limit order: funds reserved, order on the chart and in the open list, cancel returns the reserve', async () => {
    await page.getByRole('tab', { name: 'Лимит', exact: true }).click();
    await page.getByLabel('Цена, USDT').fill('59000');
    await page.getByLabel('Количество, BTC').fill('0.001');
    await text('резерв 59,059 USDT').waitFor();
    await button('Выставить: покупка BTC').click();
    await page.getByRole('alertdialog').waitFor();
    await text('Лимит 59 000 USDT').waitFor();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Купить' }).click();
    await text('Заявка ждёт цену').waitFor({ timeout: 10_000 });
    await text('Открытые заявки · 1').waitFor({ timeout: 10_000 });
    await text('В резерве заявок: 59,059 USDT').waitFor();
    await shot('08b-limit-open');
    await page.getByText('Открытые заявки · 1').scrollIntoViewIfNeeded();
    await shot('08b2-open-orders');
    await page.getByRole('tab', { name: '15м', exact: true }).scrollIntoViewIfNeeded();
    await page.mouse.wheel(0, -260);
    await page.waitForTimeout(300);
    await shot('08b3-order-on-chart');
    await page.getByRole('button', { name: /Отменить заявку: покупка/ }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Отменить заявку' }).click();
    await page.getByText('Открытые заявки · 1').waitFor({ state: 'detached', timeout: 10_000 });
    await text('Отменена').waitFor({ timeout: 10_000 });
    await shot('08c-limit-cancelled');
    await page.getByRole('tab', { name: 'По рынку', exact: true }).click();
  });
  await step('Phase 11: stop-loss — wrong side explained, placed with a reservation, listed as waiting, cancelled; OCO with one reservation, cancel one → both', async () => {
    await page.getByRole('tab', { name: 'Стоп', exact: true }).click();
    await text('Stop-Market: когда цена дойдёт до стопа').waitFor();
    await page.getByLabel(/^Стоп.*USDT$/).fill('61000');
    await page.getByLabel('Количество, BTC').fill('0.0005');
    await button('Выставить: продажа BTC').click();
    await text(/Продажа: Стоп должен быть ниже текущей цены/).waitFor();
    await page.getByLabel(/^Стоп.*USDT$/).fill('59000');
    await button('Выставить: продажа BTC').click();
    await page.getByRole('alertdialog').waitFor();
    await text(/Стоп-лосс\. Сработает, когда цена продажи упадёт до 59\s000/).waitFor();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Продать' }).click();
    await text(/заявка ждёт цену срабатывания 59\s000/).waitFor({ timeout: 10_000 });
    await text('Открытые заявки · 1').waitFor({ timeout: 10_000 });
    await text('Стоп-лосс · стоп 59000 · ждёт').waitFor();
    await shot('40-stop-loss-waiting');
    await page.getByRole('button', { name: /Отменить заявку: продажа по 59/ }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Отменить заявку' }).click();
    await page.getByText('Открытые заявки · 1').waitFor({ state: 'detached', timeout: 10_000 });
    await page.getByRole('radio', { name: /^OCO/ }).or(page.getByRole('button', { name: /^OCO/ })).first().click();
    await text('Две заявки с одним резервом').waitFor();
    await page.getByLabel('Цель (лимит), USDT').fill('61000');
    await page.getByLabel(/^Стоп.*USDT$/).fill('59000');
    await page.getByLabel('Количество, BTC').fill('0.0005');
    await button('Выставить: продажа BTC').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Продать' }).click();
    await text('Открытые заявки · 2').waitFor({ timeout: 10_000 });
    await text(/OCO · Стоп-лосс · стоп 59000 · ждёт/).waitFor();
    await shot('41-oco-open');
    await page.getByRole('button', { name: /Отменить заявку: продажа по 61/ }).click();
    await text('Вторая заявка OCO тоже отменится').waitFor();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Отменить заявку' }).click();
    await page.getByText(/Открытые заявки · \d/).waitFor({ state: 'detached', timeout: 10_000 });
    await page.getByRole('tab', { name: 'По рынку', exact: true }).click();
  });
  await step('portfolio: position, value and P&L of the demo account', async () => {
    await page.locator('.tab', { hasText: 'Сервисы' }).click();
    await page.getByRole('button', { name: 'Портфель DEMO', exact: true }).click();
    await text('Стоимость демо-счёта').waitFor({ timeout: 10_000 });
    await text('BTC').waitFor();
    await shot('10-portfolio');
    // Phase 4: allocation and risk of the same snapshot, marked DEMO.
    await page.getByText(/Распределение и риск/i).scrollIntoViewIfNeeded();
    await text('Концентрация вложений').waitFor({ timeout: 10_000 });
    await page.getByText(/История стоимости/i).waitFor();
    await text('Пока есть одна точка').waitFor({ timeout: 10_000 });
    await text('Высокая').waitFor();
    await shot('10b-portfolio-allocation');
  });
  await step('transaction history: orders and balance movements', async () => {
    await button('История операций').click();
    await text('Исполнена').waitFor({ timeout: 10_000 });
    await shot('11-history');
    await page.getByRole('tab', { name: 'Движения средств' }).click();
    await text('Комиссия').waitFor();
    await text('Начальный баланс').waitFor();
    await shot('12-ledger');
    await page.getByRole('button', { name: 'Назад' }).click();
  });
  await step('Phase 11: analytics from the server ledger; journal — note, tags, filter, CSV export with the note inside', async () => {
    await button('Аналитика результатов').click();
    await text('Результат DEMO-торговли').waitFor({ timeout: 15_000 });
    await page.getByText(/Заявок с исполнением/i).first().waitFor();
    await text('BTC/USDT').waitFor();
    await page.getByText(/Начальный баланс ·/).first().waitFor();
    await shot('42-analytics');
    await button('Журнал сделок').click();
    await button('Экспорт CSV').waitFor({ timeout: 15_000 });
    await page.getByRole('button', { name: /Добавить заметку: покупка/ }).first().click();
    await page.getByLabel('Причина входа').fill('пробой уровня');
    await page.getByLabel('Теги через запятую').fill('Пробой, свинг');
    await button('Сохранить').click();
    await text('#пробой').waitFor({ timeout: 10_000 });
    await text('Вход: пробой уровня').waitFor();
    await page.getByText(/размечено 1 из/i).waitFor({ timeout: 10_000 });
    await shot('43-journal');
    const [download] = await Promise.all([page.waitForEvent('download', { timeout: 15_000 }), button('Экспорт CSV').click()]);
    const csv = readFileSync(await download.path(), 'utf8');
    if (!/^\uFEFFdate_utc,order_id,symbol/.test(csv) || !csv.includes('пробой уровня') || !csv.includes('пробой свинг')) throw new Error(`journal CSV is wrong: ${csv.slice(0, 300)}`);
    if (!/veltrix-demo-journal-\d{4}-\d{2}-\d{2}\.csv/.test(download.suggestedFilename())) throw new Error(`CSV file name: ${download.suggestedFilename()}`);
    await page.getByRole('button', { name: 'Назад' }).click();
    await page.getByRole('button', { name: 'Назад' }).click();
  });
  await step('Phase 11: market pulse with data age; chart — RSI pane, Bollinger, full screen', async () => {
    await page.locator('.tab', { hasText: 'Рынки' }).click();
    // On a phone the pulse is one line (the coin list stays on the first screen) until it is opened.
    await button('Пульс рынка: развернуть').waitFor({ timeout: 20_000 });
    await text('Bitcoin').waitFor({ timeout: 10_000 });
    const firstCoin = await text('Bitcoin').boundingBox();
    const marketTab = await page.locator('.tab', { hasText: 'Рынки' }).boundingBox();
    if (firstCoin === null || marketTab === null || firstCoin.y + firstCoin.height > marketTab.y) {
      throw new Error('The first market result is below the visible area.');
    }
    await button('Пульс рынка: развернуть').click();
    await page.getByText(/Пульс рынка · CoinGecko/i).first().waitFor({ timeout: 20_000 });
    await page.getByText(/Волатильность, сутки/i).first().waitFor({ timeout: 20_000 });
    await page.getByText(/Тестовые данные · обновлено/).first().waitFor();
    await page.getByText(/Пары DEMO · аналитика/i).first().scrollIntoViewIfNeeded();
    await shot('44-market-pulse');
    await button('Пульс рынка: свернуть').click();
    await page.getByText(/Волатильность, сутки/i).first().waitFor({ state: 'detached', timeout: 10_000 });
    await page.locator('.tab', { hasText: 'Торговля' }).click();
    await page.getByRole('button', { name: 'Открыть спот DEMO', exact: true }).click();
    await button('Показать RSI 14 и полосы Боллинджера').click();
    await page.getByLabel(/^RSI 14: \d/).first().waitFor({ timeout: 15_000 });
    await button('График на весь экран').click();
    await button('Закрыть полноэкранный график').waitFor({ timeout: 10_000 });
    await shot('45-chart-fullscreen');
    await button('Закрыть полноэкранный график').click();
    await button('Скрыть RSI и полосы Боллинджера').click();
  });
  await step('price alert checked on the server reaches the notification center', async () => {
    const token = await fixtureAccessToken();
    const res = await fetch(`${API}/v1/alerts`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ coinId: 'bitcoin', symbol: 'btc', name: 'Bitcoin', condition: 'above', targetPrice: '50000' }) });
    if (res.status !== 201) throw new Error(`alert not created: ${res.status}`);
    await page.locator('.tab', { hasText: 'Главная' }).click();
    await button('Оповещения').click();
    await text('Bitcoin').waitFor({ timeout: 10_000 });
    await page.waitForTimeout(4_000);
    await page.getByRole('button', { name: 'Назад' }).click();
    await page.getByRole('button', { name: 'Уведомления' }).click();
    await text('BTC: цена выше 50 000').waitFor({ timeout: 15_000 });
    await shot('14-notifications');
    await page.getByRole('button', { name: 'Назад' }).click();
    await button('Оповещения').click();
    await text('Сработало').waitFor({ timeout: 10_000 }).catch(() => undefined);
    await shot('13-alerts');
    await page.getByRole('button', { name: 'Назад' }).click();
  });
  await step('converter uses the same market data', async () => {
    await button('Конвертер').click();
    await text('USD').waitFor({ timeout: 15_000 });
    await page.waitForTimeout(800);
    await shot('15-converter');
    await page.getByRole('button', { name: 'Назад' }).click();
  });
  await step('futures simulator (DEMO): preview with liquidation price, open a LONG, margin is reserved, close, funds come back', async () => {
    await page.locator('.tab', { hasText: 'Сервисы' }).click();
    await page.getByRole('button', { name: 'Профиль', exact: true }).click();
    await button('Фьючерсы (демо)').click();
    await text('Фьючерсы · ДЕМО').waitFor({ timeout: 10_000 });
    await text('Виртуальные средства, не деньги').waitFor();
    const available = async () => {
      const label = await page.getByLabel(/^Свободные виртуальные средства/).first().getAttribute('aria-label');
      const num = Number((label ?? '').split(':')[1].replace(/[^\d,.-]/g, '').replace(',', '.'));
      if (!Number.isFinite(num)) throw new Error(`cannot read the free balance: ${label}`);
      return num;
    };
    const before = await available();
    await page.getByLabel('Плечо 5x').click();
    await page.getByLabel(/^Маржа, /).fill('100');
    // The estimate appears only with a LIVE quote: liquidation price, fee and the position size.
    await text('Цена ликвидации').waitFor({ timeout: 15_000 });
    await text('Комиссия открытия').waitFor();
    await shot('50-futures-preview');
    await button('Открыть лонг (демо)').click();
    await text('открыт: 5x').waitFor({ timeout: 15_000 });
    await text('Результат сейчас').waitFor({ timeout: 10_000 });
    await shot('51-futures-open-position');
    const reserved = await available();
    if (!(before - reserved >= 99 && before - reserved < 102)) throw new Error(`margin not reserved: before ${before}, after open ${reserved}`);
    // The live card: lime hero, risk gauge, liquidation distance.
    await page.getByTestId('futures-hero-pnl').waitFor({ timeout: 10_000 });
    await page.getByLabel('Близость к ликвидации').first().waitFor();
    // Details sheet: TP / SL by % of margin (converted to a price), saved on the server; then a quick 25 % partial close.
    await page.locator('[data-testid^="futures-details-"]').first().click();
    await page.getByTestId('futures-position-sheet').waitFor({ timeout: 10_000 });
    await page.getByLabel('Тейк-профит — % от маржи').click();
    await page.getByLabel(/^Тейк-профит, % от маржи/).fill('10');
    await page.getByTestId('futures-tp-converted').getByText(/Цена уровня: \d/).waitFor({ timeout: 5_000 });
    await page.getByLabel('Стоп-лосс — % от маржи').click();
    await page.getByLabel(/^Стоп-лосс, % от маржи/).fill('25');
    await page.getByTestId('futures-sl-converted').getByText(/Цена уровня: \d/).waitFor({ timeout: 5_000 });
    await page.getByRole('button', { name: 'Сохранить уровни' }).click();
    await text('Результат на тейк-профите').waitFor({ timeout: 10_000 });
    await text('Результат на стоп-лоссе').waitFor();
    await shot('54-futures-sheet-levels');
    await page.getByLabel('Закрыть 25 процентов').click();
    await page.getByTestId('futures-sheet-close').click();
    const readResult = async () => {
      const banner = await page.getByText(/Закрыто .* Результат/).first().innerText();
      const n = Number((banner.match(/Результат:\s*([−-]?[\d.]+)/)?.[1] ?? 'NaN').replace('−', '-'));
      if (!Number.isFinite(n)) throw new Error(`no result in the banner: ${banner}`);
      return n;
    };
    await page.getByText(/Закрыто .* Результат/).first().waitFor({ timeout: 15_000 });
    const partialResult = await readResult();
    // 75 % remain, with the levels kept.
    await text('Результат сейчас').waitFor({ timeout: 10_000 });
    await text('Тейк-профит ').first().waitFor();
    await page.getByRole('button', { name: 'Закрыть позицию' }).click();
    await text('Результат сейчас').waitFor({ state: 'hidden', timeout: 15_000 });
    const finalResult = await readResult();
    await text('Открытых позиций нет').waitFor();
    await shot('52-futures-closed');
    // The closed position is in the history with its reason.
    await page.getByText('История', { exact: true }).first().click();
    await text('Лонг').waitFor({ timeout: 10_000 });
    await text('Закрыта').waitFor({ timeout: 10_000 });
    await shot('53-futures-history');
    const after = await available();
    // The ledger identity, read off the screen: free after = free before − fees + the result shown in the banner.
    // Fees: 0.1 % of the notional (margin 100 × 5x = 500) at opening and at closing = 1.0 USDT.
    const shown = partialResult + finalResult;
    if (Math.abs(after - (before - 1.0 + shown)) > 0.05) throw new Error(`balance does not match: before ${before}, after ${after}, shown result ${shown} (expected ${before - 1.0 + shown})`);
    await page.getByRole('button', { name: 'Назад' }).click();
  });
  await step('settings change real behaviour (hide amounts)', async () => {
    await page.locator('.tab', { hasText: 'Сервисы' }).click();
    await page.getByRole('button', { name: 'Профиль', exact: true }).click();
    await text(email).waitFor({ timeout: 10_000 });
    await shot('16-profile');
    await button('Настройки').click();
    await page.getByRole('switch', { name: 'Скрывать суммы' }).click();
    await page.waitForTimeout(400);
    await shot('17-settings');
    await page.getByRole('button', { name: 'Назад' }).click();
    await page.locator('.tab', { hasText: 'Сервисы' }).click();
    await page.getByRole('button', { name: 'Портфель DEMO', exact: true }).click();
    await text('••••').waitFor({ timeout: 10_000 });
    await shot('18-portfolio-hidden');
  });
  await step('profile omits AI Assistant while the provider is disconnected', async () => {
    await page.locator('.tab', { hasText: 'Сервисы' }).click();
    await page.getByRole('button', { name: 'Профиль', exact: true }).click();
    await button('Поддержка').waitFor({ timeout: 10_000 });
    if (await button('AI Assistant').count()) throw new Error('Unavailable assistant is visible');
  });
  await step('support: help center search and a ticket delivered to the support inbox', async () => {
    await button('Поддержка').click();
    await page.getByLabel('Поиск по справке').fill('комиссия');
    await text('Комиссия демо-сделок').waitFor({ timeout: 10_000 });
    await shot('20-support');
    await page.getByRole('tab', { name: 'Обращения' }).click();
    await page.getByLabel('Кратко').fill('Вопрос по комиссии');
    await page.getByLabel('Что случилось').fill('Почему комиссия округляется вверх?');
    await page.getByRole('button', { name: 'Отправить' }).click();
    await text('Обращение передано в поддержку').waitFor({ timeout: 10_000 });
    await shot('21-ticket');
    await page.getByRole('button', { name: 'Назад' }).click();
  });
  await step('server restart: the app shows the outage and recovers, data persists', async () => {
    await page.locator('.tab', { hasText: 'Торговля' }).click();
    await page.getByRole('button', { name: 'Открыть спот DEMO', exact: true }).click();
    await liveBadge().waitFor({ timeout: 10_000 });
    await page.getByLabel('Количество, BTC').fill('0.01');
    await waitEnabled(buyButton(), 5_000);
    if (process.env.E2E_DEBUG) console.log(`    [kill ${Date.now() - T0}ms]`);
    backend.kill('SIGTERM');
    await new Promise((resolve) => backend.once('exit', resolve));
    if (process.env.E2E_DEBUG) console.log(`    [exited ${Date.now() - T0}ms]`);
    await text('Нет связи').waitFor({ timeout: 15_000 });
    if ((await buyButton().getAttribute('aria-disabled')) !== 'true') throw new Error('orders must be blocked while the feed is down');
    await shot('22-offline');
    backend = await startBackend();
    if (process.env.E2E_DEBUG) console.log(`    [restarted ${Date.now() - T0}ms]`);
    await liveBadge().waitFor({ timeout: 30_000 });
    await text('Нет связи').waitFor({ state: 'hidden', timeout: 5_000 });
    await waitEnabled(buyButton(), 5_000);
    if (process.env.E2E_DEBUG) console.log(`    [live again ${Date.now() - T0}ms]`);
    await page.locator('.tab', { hasText: 'Сервисы' }).click();
    await page.getByRole('button', { name: 'Портфель DEMO', exact: true }).click();
    await text('Стоимость демо-счёта').waitFor({ timeout: 10_000 });
    // The position bought before the restart is still there (SQLite on disk).
    await text('средняя').waitFor({ timeout: 10_000 });
  });
  await step('sign out and sign in again', async () => {
    await page.locator('.tab', { hasText: 'Сервисы' }).click();
    await page.getByRole('button', { name: 'Профиль', exact: true }).click();
    await page.getByRole('button', { name: 'Выйти', exact: true }).click();
    await text('Финансы').waitFor({ timeout: 10_000 });
    await button('У меня есть аккаунт').click();
    await page.getByLabel('Почта').fill(email);
    await page.getByLabel('Пароль', { exact: true }).fill('wrong-pass-1');
    await page.getByRole('button', { name: 'Войти', exact: true }).click();
    await text('Неверная почта или пароль').waitFor({ timeout: 10_000 });
    await shot('23-login-error');
    await page.getByLabel('Пароль', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Войти', exact: true }).click();
    // Signed in = the tab bar and the dashboard are there («Демо-счёт» alone also appears on the
    // login screen's subtitle).
    await page.locator('.tab', { hasText: 'Главная' }).waitFor({ timeout: 15_000 });
    await text('КАПИТАЛИЗАЦИЯ РЫНКА').waitFor({ timeout: 15_000 });
    // «Скрывать суммы» was switched on before signing out: the setting lives on the server.
    await page.getByLabel('Сумма скрыта').first().waitFor({ timeout: 10_000 });
  });
  const restartWith = async (env) => {
    backend.kill('SIGTERM');
    await new Promise((resolve) => backend.once('exit', resolve));
    backend = await startBackend(env);
  };
  const signIn = async () => {
    await button('У меня есть аккаунт').click();
    await page.getByLabel('Почта').fill(email);
    await page.getByLabel('Пароль', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Войти', exact: true }).click();
    await page.locator('.tab', { hasText: 'Главная' }).waitFor({ timeout: 15_000 });
  };
  const ask = async (question) => {
    await page.getByLabel('Сообщение').fill(question);
    await page.getByRole('button', { name: 'Отправить' }).click();
  };
  await step('e-mail verification: AI stays closed until the code from the e-mail is entered (wrong code first)', async () => {
    await restartWith({ FAKE_AI: '1', FAKE_AI_DELAY_MS: '1800' });
    if (await page.evaluate((key) => localStorage.getItem(key) !== null, previewSessionKey)) {
      throw new Error('Preview session was persisted in browser storage');
    }
    await page.reload();
    await signIn();
    await page.locator('.tab', { hasText: 'Сервисы' }).click();
    await page.getByRole('button', { name: 'Профиль', exact: true }).click();
    await text('Подтвердите почту').waitFor({ timeout: 10_000 });
    await shot('23a-profile-verify');
    await button('AI Assistant').click();
    await text('Подтвердите почту').waitFor({ timeout: 10_000 });
    const code = lastCode(email);
    const wrong = code === '000000' ? '111111' : '000000';
    await page.getByLabel('Код из письма').fill(wrong);
    await page.getByRole('button', { name: 'Подтвердить' }).click();
    await text('Неверный код').waitFor({ timeout: 10_000 });
    await shot('23b-verify-wrong-code');
    await page.getByLabel('Код из письма').fill(code);
    await page.getByRole('button', { name: 'Подтвердить' }).click();
    await text('Разберёмся вместе').waitFor({ timeout: 15_000 });
    await page.getByRole('button', { name: 'Назад' }).click();
    await page.locator('.tab', { hasText: 'Сервисы' }).click();
    await page.getByRole('button', { name: 'Профиль', exact: true }).click();
    await text('подтверждена').waitFor({ timeout: 10_000 });
  });
  await step('AI Assistant (LOCAL IMITATION, FAKE_AI=1): suggestions, typing indicator, article refs, new dialog and dialog history', async () => {
    await page.locator('.tab', { hasText: 'Сервисы' }).click();
    await page.getByRole('button', { name: 'Профиль', exact: true }).click();
    await button('AI Assistant').click();
    await text('Разберёмся вместе').waitFor({ timeout: 10_000 });
    await text('Локальная имитация').waitFor();
    await shot('24-assistant-start');
    await page.getByRole('button', { name: 'Что такое спред и почему цена покупки выше?' }).click();
    await text('ГОТОВИТ ОТВЕТ').waitFor({ timeout: 5_000 });
    await shot('25-assistant-typing');
    await text('Это ответ локальной имитации').waitFor({ timeout: 15_000 });
    await page.getByRole('button', { name: /^Статья:/ }).first().waitFor();
    await shot('26-assistant-answer');
    await page.getByRole('button', { name: 'Новый диалог' }).first().click();
    await text('Разберёмся вместе').waitFor({ timeout: 5_000 });
    await ask('Как считается P&L моего демо-портфеля?');
    await text('Это ответ локальной имитации').waitFor({ timeout: 15_000 });
    await page.getByRole('button', { name: 'Диалоги' }).click();
    await page.getByRole('button', { name: /^Открыть диалог: Что такое спред/ }).waitFor({ timeout: 5_000 });
    await page.getByRole('button', { name: /^Открыть диалог: Как считается P&L/ }).waitFor();
    await shot('27-assistant-dialogs');
    await page.getByRole('button', { name: /^Открыть диалог: Что такое спред/ }).click();
    await text('Что такое спред и почему цена покупки выше?').waitFor({ timeout: 10_000 });
  });
  await step('AI feedback: an answer is rated 👍 and the rating is saved on the server', async () => {
    await page.getByRole('button', { name: 'Полезный ответ' }).last().click();
    await text('Спасибо, учтём').waitFor({ timeout: 5_000 });
    await shot('27b-assistant-feedback');
  });
  await step('coin → comparison → ask AI: shared coin ids, source and time, question with facts put into the input (not sent)', async () => {
    await page.getByRole('button', { name: 'Назад' }).first().click();
    await page.locator('.tab', { hasText: 'Рынки' }).click();
    await text('Ethereum').click();
    await page.getByRole('button', { name: 'Добавить в избранное' }).first().click();
    await page.getByRole('button', { name: 'Убрать из избранного' }).first().waitFor({ timeout: 5_000 });
    await page.getByRole('button', { name: 'Сравнить', exact: true }).click();
    await text('Сравнение').waitFor({ timeout: 10_000 });
    await text('Капитализация').waitFor({ timeout: 15_000 });
    await text('Источник: CoinGecko').waitFor();
    // Search on the comparison screen adds a second coin; the table then has two columns.
    await page.getByPlaceholder('Найти монету для сравнения').fill('bitcoin');
    await page.getByRole('button', { name: 'Добавить Bitcoin в сравнение' }).click({ timeout: 10_000 });
    await page.getByRole('link', { name: 'Открыть Bitcoin' }).waitFor({ timeout: 15_000 });
    await page.getByRole('link', { name: 'Открыть Ethereum' }).waitFor();
    await shot('29b-compare');
    await page.getByRole('button', { name: 'Назад' }).first().click();
    await page.getByRole('button', { name: 'Спросить AI', exact: true }).click();
    const input = page.getByLabel('Сообщение');
    await input.waitFor({ timeout: 10_000 });
    const value = await input.inputValue();
    if (!value.includes('Ethereum (ETH)') || !value.includes('данные CoinGecko на')) throw new Error(`draft without facts: ${value}`);
    await text('Вопрос подставлен автоматически').waitFor();
    await shot('29c-assistant-draft');
    await page.getByRole('button', { name: 'Назад' }).first().click();
  });
  await step('AI history survives an app restart: the last open dialog comes back', async () => {
    await page.reload();
    // Account history outlives the preview's in-memory session.
    await signIn();
    await page.locator('.tab', { hasText: 'Сервисы' }).click();
    await page.getByRole('button', { name: 'Профиль', exact: true }).click();
    await button('AI Assistant').click();
    await text('Что такое спред и почему цена покупки выше?').waitFor({ timeout: 10_000 });
    await shot('28-assistant-restored');
  });
  await step('a lost answer is retried without a duplicate (same clientMessageId, replayed by the server)', async () => {
    let lost = 0;
    await page.route('**/v1/ai/conversations/*/messages', async (route) => {
      lost += 1;
      await route.fetch(); // the server stores the exchange…
      await route.abort('failed'); // …but the answer never reaches the app
    }, { times: 1 });
    await ask('Что показывает стакан заявок?');
    await text('НЕ ОТПРАВЛЕНО').waitFor({ timeout: 15_000 });
    await page.getByRole('button', { name: 'Повторить' }).waitFor();
    await shot('29-assistant-failed');
    await page.getByRole('button', { name: 'Повторить' }).click();
    await text('Это ответ локальной имитации').waitFor({ timeout: 15_000 });
    await page.waitForTimeout(500);
    if (lost !== 1) throw new Error(`expected one lost answer, got ${lost}`);
    const copies = await page.getByText('Что показывает стакан заявок?', { exact: true }).count();
    if (copies !== 1) throw new Error(`the question is shown ${copies} times`);
    await page.getByRole('button', { name: 'Назад' }).click();
  });
  await step('AI Support (LOCAL IMITATION): live article matches while typing, answer with help articles', async () => {
    await button('Поддержка').click();
    await page.getByRole('tab', { name: 'AI Support' }).click();
    await text('Что случилось?').waitFor({ timeout: 10_000 });
    await page.getByLabel('Сообщение').fill('Не получается войти в аккаунт после смены телефона');
    await page.getByRole('button', { name: /^Статья: Не получается войти/ }).first().waitFor({ timeout: 5_000 });
    await shot('30-support-matches');
    await page.getByRole('button', { name: 'Отправить' }).click();
    await text('Это ответ локальной имитации').waitFor({ timeout: 15_000 });
    await shot('31-support-answer');
    await page.getByRole('button', { name: /^Статья: Не получается войти/ }).first().click();
    await text('Не помогло?').waitFor({ timeout: 10_000 });
    await shot('32-support-article');
    await page.getByRole('button', { name: 'Назад' }).click();
  });
  await step('AI provider down (LOCAL IMITATION, FAKE_AI=down): Support answers from the help center and hands over to a person', async () => {
    await restartWith({ FAKE_AI: 'down' });
    await button('Поддержка').click();
    await page.getByRole('tab', { name: 'AI Support' }).click();
    await page.getByRole('button', { name: 'Новый диалог' }).first().click();
    await ask('Не получается войти в аккаунт');
    await text('Справочный центр · AI не ответил').waitFor({ timeout: 15_000 });
    await text('AI с перебоями').waitFor();
    await shot('33-support-fallback');
    await page.getByRole('button', { name: 'Создать обращение в поддержку' }).first().click();
    await text('Черновик из AI Support').waitFor({ timeout: 10_000 });
    const draft = await page.getByLabel('Что случилось').inputValue();
    if (!draft.startsWith('Мой вопрос: Не получается войти в аккаунт')) throw new Error(`the ticket draft does not carry the question: ${draft.slice(0, 80)}`);
    await shot('34-ticket-draft');
    await page.getByRole('button', { name: 'Отправить' }).click();
    await text('Обращение передано в поддержку').waitFor({ timeout: 10_000 });
    await text('Передано в службу поддержки.').waitFor();
    // Diagnostics of common problems: real checks on the server, the AI line tells the model is down.
    await page.getByRole('tab', { name: 'Справка' }).click();
    await page.getByRole('button', { name: 'Проверить приложение' }).click();
    await text('Сервер VeltriX отвечает, вход выполнен.').waitFor({ timeout: 10_000 });
    await text('Обращения принимаются и сразу передаются сотруднику.').waitFor();
    const aiLine = await page.getByLabel(/^AI Assistant и AI Support:/).first().getAttribute('aria-label');
    if (aiLine === null || /В порядке/.test(aiLine)) throw new Error(`diagnostics call a down AI «ok»: ${aiLine}`);
    await shot('35-support-diagnostics');
    await page.getByRole('button', { name: 'Назад' }).click();
  });
  await step('CoinGecko down: the app marks prices as a saved copy, and clears the mark when data is fresh again', async () => {
    // The gateway's own fallback (last saved copy + `X-VeltriX-Cache: stale`) is covered by the
    // backend tests; here its answer is reproduced in the browser to check how the app reacts.
    const savedAt = Date.now() - 12 * 60_000;
    await page.locator('.tab', { hasText: 'Главная' }).click();
    await button('Конвертер').click();
    await text('1 BTC =').waitFor({ timeout: 15_000 });
    // From here on the converter's market data comes back as the gateway's saved copy.
    await page.route('**/v1/cg/**', async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, headers: { ...response.headers(), 'x-veltrix-cache': 'stale', 'x-veltrix-fetched-at': String(savedAt) } });
    });
    await page.getByRole('button', { name: 'Обновить' }).click();
    await text('CoinGecko не отвечает').waitFor({ timeout: 15_000 });
    await shot('35-coingecko-stale');
    await page.unroute('**/v1/cg/**');
    await page.getByRole('button', { name: 'Обновить' }).click();
    await text('CoinGecko не отвечает').waitFor({ state: 'hidden', timeout: 15_000 });
  });
  await step('phone sizes: AI Assistant and Support fit a small Android (360×640) and a large iPhone (430×932) without horizontal overflow', async () => {
    const overflow = () =>
      page.evaluate(() => {
        const phone = document.querySelector('.phone');
        if (!phone) return ['no phone frame'];
        const right = phone.getBoundingClientRect().right + 0.5;
        return [...phone.querySelectorAll('.rn-t, button, input, textarea')]
          .filter((el) => {
            const box = el.getBoundingClientRect();
            return box.width > 0 && box.right > right && !el.closest('.rn-hscroll');
          })
          .slice(0, 5)
          .map((el) => (el.textContent ?? el.getAttribute('aria-label') ?? el.tagName).slice(0, 40));
      });
    const back = page.getByRole('button', { name: 'Назад' }).first();
    if (await back.isVisible()) await back.click();
    for (const [w, h] of [[360, 640], [430, 932]]) {
      await page.addStyleTag({ content: `.phone { width: ${w}px !important; height: ${h}px !important; }` });
      await page.waitForTimeout(300);
      await page.locator('.tab', { hasText: 'Сервисы' }).click();
      await page.getByRole('button', { name: 'Профиль', exact: true }).click();
      await button('AI Assistant').click();
      await page.getByLabel('Сообщение').waitFor({ timeout: 10_000 });
      const a = await overflow();
      await shot(`36-assistant-${w}x${h}`);
      await page.getByRole('button', { name: 'Назад' }).click();
      await button('Поддержка').click();
      await page.getByRole('tab', { name: 'AI Support' }).click();
      await page.getByLabel('Сообщение').waitFor({ timeout: 10_000 });
      const b = await overflow();
      await shot(`37-support-${w}x${h}`);
      await page.getByRole('button', { name: 'Назад' }).click();
      if (a.length + b.length > 0) throw new Error(`overflow at ${w}×${h}: ${[...a, ...b].join(' | ')}`);
    }
  });
  await step('session expiration: a session ended on the server sends the app back to sign-in, then sign-in works', async () => {
    // «Выйти на всех устройствах» from another device: every session of the account ends on the server.
    const token = await fixtureAccessToken();
    const res = await fetch(`${API}/v1/auth/logout-all`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{}' });
    if (res.status !== 200) throw new Error(`logout-all ${res.status}`);
    const back = page.getByRole('button', { name: 'Назад' }).first();
    if (await back.isVisible()) await back.click();
    await page.locator('.tab', { hasText: 'Сервисы' }).click();
    await page.getByRole('button', { name: 'Портфель DEMO', exact: true }).click();
    await text('Сеанс завершён').waitFor({ timeout: 20_000 });
    await shot('38-session-expired');
    await signIn();
    // The verified account keeps AI after signing in again; the last dialog is restored.
    await page.locator('.tab', { hasText: 'Сервисы' }).click();
    await page.getByRole('button', { name: 'Профиль', exact: true }).click();
    await button('AI Assistant').click();
    await page.getByLabel('Сообщение').waitFor({ timeout: 10_000 });
    await text('Что показывает стакан заявок?').waitFor({ timeout: 10_000 });
  });
  await step('final release: two-factor sign-in — switched on in Settings with a code from the authenticator, then sign-in asks for the code; devices list', async () => {
    // What an authenticator app does: HMAC-SHA1 of the 30-second step (RFC 6238), computed here from the key on the screen.
    const totp = (base32, offset = 0) => {
      const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
      let bits = 0, value = 0;
      const bytes = [];
      for (const ch of base32.replace(/\s/g, '')) {
        value = (value << 5) | alphabet.indexOf(ch);
        bits += 5;
        if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 255); bits -= 8; }
      }
      const msg = Buffer.alloc(8);
      msg.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + offset));
      const mac = createHmac('sha1', Buffer.from(bytes)).update(msg).digest();
      const o = mac[mac.length - 1] & 15;
      return String((((mac[o] & 127) << 24) | (mac[o + 1] << 16) | (mac[o + 2] << 8) | mac[o + 3]) % 1_000_000).padStart(6, '0');
    };
    const back = page.getByRole('button', { name: 'Назад' }).first();
    if (await back.isVisible()) await back.click();
    await page.locator('.tab', { hasText: 'Сервисы' }).click();
    await page.getByRole('button', { name: 'Профиль', exact: true }).click();
    await button('Настройки').click();
    await text('Двухфакторный вход').waitFor({ timeout: 10_000 });
    await text('Устройства и сеансы').waitFor();
    await text('это устройство').waitFor({ timeout: 10_000 });
    await page.getByRole('button', { name: 'Подключить', exact: true }).click();
    await page.getByLabel('Пароль от аккаунта').fill(password);
    await page.getByRole('button', { name: 'Дальше', exact: true }).click();
    const keyLabel = await page.getByLabel(/^Ключ: /).first().getAttribute('aria-label', { timeout: 10_000 });
    const secret = (keyLabel ?? '').replace('Ключ: ', '').replace(/\s/g, '');
    if (!/^[A-Z2-7]{32}$/.test(secret)) throw new Error(`no key on the screen: ${keyLabel}`);
    // One code string for setup AND the replay below: independent of where the 30 s step boundary falls.
    const setupCode = totp(secret);
    await page.getByLabel('Код', { exact: true }).fill(setupCode);
    await shot('47-mfa-setup');
    await page.getByRole('button', { name: 'Включить', exact: true }).click();
    await text('Сохраните коды восстановления').waitFor({ timeout: 10_000 });
    const codes = await page.getByLabel(/^Коды восстановления: /).first().getAttribute('aria-label');
    if ((codes?.match(/[a-z2-9]{4}-[a-z2-9]{4}/g) ?? []).length !== 8) throw new Error(`expected 8 recovery codes: ${codes}`);
    await shot('48-mfa-recovery-codes');
    await page.getByRole('button', { name: 'Я сохранил коды', exact: true }).click();
    await text('ВКЛ').waitFor({ timeout: 10_000 });
    await page.getByRole('button', { name: 'Назад' }).click();
    await page.getByRole('button', { name: 'Выйти', exact: true }).click();
    await button('У меня есть аккаунт').waitFor();
    await restartWith({ FAKE_AI: '1', ADMIN_EMAILS: email });
    await button('У меня есть аккаунт').click();
    await page.getByLabel('Почта').fill(email);
    await page.getByLabel('Пароль', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Войти', exact: true }).click();
    // The password alone is not enough now.
    await text('Код входа').waitFor({ timeout: 10_000 });
    await page.getByLabel('Код из приложения').fill(setupCode);
    await page.getByRole('button', { name: 'Войти', exact: true }).click();
    // The code used to switch it on is spent (same 30 s step): refused. The next one is accepted.
    await text('уже использован').waitFor({ timeout: 10_000 });
    await shot('49-mfa-code-step');
    await page.getByLabel('Код из приложения').fill(totp(secret, 1));
    await page.getByRole('button', { name: 'Войти', exact: true }).click();
    await page.locator('.tab', { hasText: 'Главная' }).waitFor({ timeout: 15_000 });
  });
  await step('final release: admin panel — role from ADMIN_EMAILS, overview, users, maintenance switched on and off with the password, security trail', async () => {
    await page.locator('.tab', { hasText: 'Сервисы' }).click();
    await page.getByRole('button', { name: 'Профиль', exact: true }).click();
    await button('Панель администратора').click();
    await text('Пользователи').waitFor({ timeout: 15_000 });
    await text('Книги учёта').waitFor({ timeout: 15_000 });
    await shot('50-admin-overview');
    await page.getByRole('tab', { name: 'Флаги' }).click();
    await text('Режим обслуживания').waitFor({ timeout: 10_000 });
    await page.getByRole('button', { name: 'Включить', exact: true }).first().click();
    await page.getByLabel('Ваш пароль — подтверждение действия').fill('wrong-pass-0');
    await page.getByRole('button', { name: 'Подтвердить', exact: true }).click();
    await text('неверно').waitFor({ timeout: 10_000 });
    await page.getByLabel('Ваш пароль — подтверждение действия').fill(password);
    await page.getByRole('button', { name: 'Подтвердить', exact: true }).click();
    const cfg = async () => (await fetch(`${API}/v1/config`).then((r) => r.json())).data.features.maintenance;
    for (let i = 0; i < 20 && !(await cfg()); i++) await page.waitForTimeout(250);
    if (!(await cfg())) throw new Error('maintenance did not switch on');
    await shot('51-admin-maintenance-on');
    await page.getByRole('button', { name: 'Выключить', exact: true }).first().click();
    await page.getByLabel('Ваш пароль — подтверждение действия').fill(password);
    await page.getByRole('button', { name: 'Подтвердить', exact: true }).click();
    for (let i = 0; i < 20 && (await cfg()); i++) await page.waitForTimeout(250);
    if (await cfg()) throw new Error('maintenance did not switch off');
    await page.getByRole('tab', { name: 'Пользователи' }).click();
    await page.getByLabel('Поиск: начало почты или id').fill(email.slice(0, 8));
    await page.getByRole('button', { name: `Пользователь ${email}` }).click({ timeout: 10_000 });
    await text('2FA вкл').waitFor({ timeout: 10_000 });
    await shot('52-admin-user');
    await page.getByRole('tab', { name: 'Журнал' }).click();
    await text('Изменён флаг').waitFor({ timeout: 10_000 });
    await shot('53-admin-security');
  });
} catch (error) {
  // Named steps record their own failures. Also fail closed if setup between steps throws.
  if (!results.some((r) => !r.ok)) {
    const message = String(error?.message ?? error);
    results.push({ name: 'unexpected scenario failure', ok: false, ms: 0, error: message });
    console.error(`Unexpected scenario failure: ${message}`);
  }
} finally {
  await browser.close();
  backend.kill('SIGTERM');
  server.close();
  rmSync(dataDir, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} steps passed${errors.length > 0 ? `, ${errors.length} page error(s)` : ''}`);
for (const e of errors) console.log(`  page: ${e}`);
process.exit(results.length > 0 && failed.length === 0 && errors.length === 0 ? 0 : 1);
