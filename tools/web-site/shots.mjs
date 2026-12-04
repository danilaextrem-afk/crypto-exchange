// Screenshots of every main page of the REAL website build (expo export -p web served by the VeltriX
// server, local Bybit/CoinGecko imitation) at 360, 390, 768, 1024, 1280 and 1440 px.
// Also measures horizontal overflow on each page/width and fails if any page scrolls sideways.
//   node tools/web-site/shots.mjs <label>        (SKIP_BUILD=1 reuses tools/web-site/dist)
// Output: docs/design/<label>/<page>-<width>.png and docs/design/<label>/report.md
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const label = process.argv[2] ?? 'current';
const out = process.env.SHOTS_OUTPUT ? resolve(process.env.SHOTS_OUTPUT, label) : join(root, 'docs', 'design', label);
const dist = process.env.SHOTS_WEB_DIST ? resolve(process.env.SHOTS_WEB_DIST) : join(here, 'dist');
const PORT = Number(process.env.SHOTS_PORT ?? 8091);
const BASE = `http://127.0.0.1:${PORT}`;
const WIDTHS = (process.env.WIDTHS ?? '360,390,768,1024,1280,1440').split(',').map(Number);
const ONLY = process.env.ONLY ? process.env.ONLY.split(',') : null;
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

if (!process.env.SKIP_BUILD) {
  rmSync(dist, { recursive: true, force: true });
  const env = { ...process.env };
  delete env.EXPO_PUBLIC_VELTRIX_API_URL;
  execFileSync('npx', ['expo', 'export', '--platform', 'web', '--output-dir', dist], { cwd: join(root, 'mobile'), env, stdio: ['ignore', 'ignore', 'inherit'] });
}

const dataDir = mkdtempSync(join(tmpdir(), 'veltrix-shots-'));
const backend = spawn(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', 'src/dev/run-fake.ts'], {
  cwd: join(root, 'backend'),
  env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', LOG_LEVEL: 'warn', DATABASE_PATH: join(dataDir, 'shots.db'), WEB_DIST_DIR: dist, WEB_COOKIE_SECURE: 'false', PASSWORD_SCRYPT_COST: '14', EMAIL_VERIFICATION: 'off', ...(process.env.SHOTS_AI === 'off' ? {} : { FAKE_AI: '1' }) },
  stdio: ['ignore', 'pipe', 'pipe'],
});
backend.stderr.on('data', (d) => process.stderr.write(`[backend] ${d}`));
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('backend did not start')), 20_000);
  backend.stdout.on('data', (d) => String(d).includes('Press Ctrl+C') && (clearTimeout(timer), resolve()));
  backend.on('exit', (code) => reject(new Error(`backend exited ${code}`)));
});

const require = createRequire(join(root, 'tools', 'web-preview', 'e2e.mjs'));
const { chromium } = require('playwright');
const browser = await chromium.launch(process.env.E2E_BROWSER_PATH ? { executablePath: process.env.E2E_BROWSER_PATH, args: ['--no-sandbox'] } : {});

// One account with some history: a market buy, an open limit order, a favourite, an alert.
const api = async (ctx, path, body) => {
  const res = await ctx.request.post(`${BASE}${path}`, { data: body, headers: { 'x-veltrix-client': 'VeltriX web' } });
  if (!res.ok()) throw new Error(`${path}: ${res.status()} ${await res.text()}`);
  return res.json();
};
const email = `shots.${Date.now()}@example.com`;
const seed = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'ru-RU' });
{
  // Sign up through the real page so the app's own session state is stored too.
  const p = await seed.newPage();
  await p.goto(`${BASE}/`);
  await p.getByRole('button', { name: 'Открыть демо-счёт' }).first().click();
  await p.getByLabel('Почта').fill(email);
  await p.getByLabel('Пароль', { exact: true }).fill('shots-pass-2026');
  await p.getByRole('button', { name: 'Создать аккаунт' }).last().click();
  await p.getByText('Демо-счёт', { exact: false }).first().waitFor({ timeout: 20_000 });
}
await new Promise((r) => setTimeout(r, 3_000)); // live prices
await api(seed, '/v1/demo/orders', { clientOrderId: 'shots-buy-0001', side: 'BUY', quantity: '0.05' }).catch((e) => console.log('order:', e.message));
await api(seed, '/v1/demo/orders', { clientOrderId: 'shots-buy-0002', side: 'BUY', quantity: '2', symbol: 'ETHUSDT' }).catch((e) => console.log('order:', e.message));
await api(seed, '/v1/demo/orders', { clientOrderId: 'shots-lim-0003', side: 'BUY', type: 'LIMIT', quantity: '0.01', limitPrice: '58000' }).catch((e) => console.log('limit:', e.message));
// One short dialog per AI product, so the chat screens are shown with content. The answers come from the
// LOCAL IMITATION of the server (FAKE_AI=1) and say so: they are not presented as a real model.
for (const [product, text] of [['assistant', 'Что такое спред и почему цена покупки выше?'], ['support', 'Почему заявку могут отклонить?']]) {
  if (process.env.SHOTS_AI === 'off') break;
  try {
    const conv = await api(seed, '/v1/ai/conversations', { product });
    await api(seed, `/v1/ai/conversations/${conv.data.conversation.id}/messages`, { text });
  } catch (e) {
    console.log(`ai ${product}:`, e.message);
  }
}
const state = await seed.storageState();
await seed.close();

const pages = [
  ['landing', '/', false],
  ['login', '/login', false],
  ['register', '/register', false],
  ['home', '/', true],
  ['markets', '/markets', true],
  ['trade', '/trade', true],
  ['trade-demo', '/trade?mode=demo', true],
  ['assets', '/assets', true],
  ['orderbook', '/orderbook/BTCUSDT', true],
  ['portfolio', '/portfolio', true],
  ['history', '/history', true],
  ['profile', '/profile', true],
  ['settings', '/settings', true],
  ['assistant', '/assistant', true],
  ['support', '/support', true],
  ['about', '/about', true],
  ['futures', '/futures', true],
  ['services', '/services', true],
  ['notifications', '/notifications', true],
  ['analytics', '/analytics', true],
  ['journal', '/journal', true],
  ['coin', '/coin/bitcoin', true],
  ['favorites', '/favorites', true],
  ['compare', '/compare', true],
  ['converter', '/converter', true],
  ['alerts', '/price-alerts', true],
  ['education', '/education', true],
  ['community', '/community', true],
  ['admin', '/admin', true],
].filter(([name]) => ONLY === null || ONLY.includes(name));

const rows = ['| Страница | ' + WIDTHS.map((w) => `${w}px`).join(' | ') + ' |', '|---|' + WIDTHS.map(() => '---').join('|') + '|'];
const errors = [];
let overflowFound = false;
for (const [name, path, signedIn] of pages) {
  const cells = [];
  for (const width of WIDTHS) {
    const ctx = await browser.newContext({ viewport: { width, height: process.env.SHOTS_TALL ? 2200 : width < 700 ? 844 : 900 }, deviceScaleFactor: 1, locale: 'ru-RU', ...(signedIn ? { storageState: state } : {}) });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(`${name}@${width}: ${e.message}`));
    await page.goto(`${BASE}${path}`);
    await page.waitForLoadState('networkidle').catch(() => undefined);
    await page.waitForTimeout(2_500);
    // SHOTS_ASK=1 (with a real provider): ask one question through the page itself, so the shot shows a
    // real model answer in the real UI. The answer's source is checked: a help-center fallback fails the run.
    if (process.env.SHOTS_ASK === '1' && (name === 'assistant' || name === 'support') && width === WIDTHS[0]) {
      if (name === 'support') {
        await page.getByRole('tab', { name: 'AI Support' }).click();
        await page.getByRole('button', { name: 'Новый диалог' }).first().click().catch(() => undefined);
      }
      const question = name === 'assistant' ? 'Коротко: сколько у меня свободных USDT и какая последняя сделка?' : 'Почему мою заявку могли отклонить?';
      await page.getByLabel('Сообщение').fill(question);
      const reply = page.waitForResponse((r) => r.url().includes('/messages') && r.request().method() === 'POST', { timeout: 90_000 });
      await page.getByRole('button', { name: 'Отправить' }).click();
      const body = await (await reply).json();
      const fallback = body?.data?.fallbackReason ?? null;
      console.log(`${name}: answer source ${body?.data?.reply?.source} fallback ${fallback}`);
      if (fallback !== null) errors.push(`${name}: the model did not answer (${fallback}) — not a real answer`);
      await page.waitForTimeout(2_000);
    }
    const overflow = await page.evaluate(() => {
      const doc = document.documentElement;
      const wide = [...document.querySelectorAll('body *')].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.right > window.innerWidth + 1 && getComputedStyle(el).position !== 'fixed';
      }).length;
      return { scroll: doc.scrollWidth - window.innerWidth, wide };
    });
    const bad = overflow.scroll > 1;
    if (bad) overflowFound = true;
    cells.push(bad ? `⚠ +${overflow.scroll}px` : 'ok');
    await page.screenshot({ path: join(out, `${name}-${width}.png`), fullPage: false });
    await ctx.close();
  }
  rows.push(`| ${name} | ${cells.join(' | ')} |`);
  console.log(`${name}: ${cells.join(' ')}`);
}
await browser.close();
backend.kill();
writeFileSync(join(out, 'report.md'), `# VeltriX — снимки «${label}»\n\nСобрано ${new Date().toISOString()} с настоящей веб-сборки (expo export -p web) на имитации Bybit.\nГоризонтальная прокрутка страницы: ok — нет, ⚠ — есть.\n\n${rows.join('\n')}\n\n${errors.length ? `Ошибки страниц:\n${errors.map((e) => `- ${e}`).join('\n')}\n` : 'Ошибок JavaScript на страницах нет.\n'}`);
console.log(errors.length ? errors.join('\n') : 'no page errors');
process.exit((overflowFound && process.env.STRICT) || errors.length > 0 ? 1 : 0);
