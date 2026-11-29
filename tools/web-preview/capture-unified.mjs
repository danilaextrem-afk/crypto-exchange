// Captures the six reference screens of the unified v3 «Lime Sheet» design at 390 px wide, full page:
//   node tools/web-preview/build.mjs [--api http://127.0.0.1:8180] && [CAPTURE_API_PORT=8180] E2E_BROWSER_PATH=/usr/bin/google-chrome node tools/web-preview/capture-unified.mjs
// Uses the same fake backend as e2e.mjs (npm run dev:fake: local imitations of Bybit/CoinGecko/AI).
// Output: docs/design/unified-390/{home,markets,trade,portfolio,assistant,profile}-390.png
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, '../../docs/design/unified-390');
mkdirSync(out, { recursive: true });
// Ports are configurable so the capture can run next to another e2e: build with `--api http://127.0.0.1:<API_PORT>`.
const PAGE_PORT = Number(process.env.CAPTURE_PAGE_PORT ?? 8099);
const API_PORT = Number(process.env.CAPTURE_API_PORT ?? 8080);
const dataDir = mkdtempSync(join(tmpdir(), 'veltrix-capture-'));
const FULL_HEIGHT = 2200;

const backend = spawn(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', 'src/dev/run-fake.ts'], {
  cwd: join(here, '../../backend'),
  env: {
    ...process.env, PORT: String(API_PORT), HOST: '127.0.0.1', LOG_LEVEL: 'warn', DATABASE_PATH: join(dataDir, 'cap.db'),
    CORS_ALLOWED_ORIGINS: `http://127.0.0.1:${PAGE_PORT}`, WS_ALLOWED_ORIGINS: `http://127.0.0.1:${PAGE_PORT}`,
    PASSWORD_SCRYPT_COST: '14', SUPPORT_EMAIL: 'support@veltrix.example', EMAIL_VERIFICATION: 'off', FAKE_AI: '1', FAKE_AI_DELAY_MS: '300',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
backend.stderr.on('data', (d) => process.stderr.write(`[backend] ${d}`));
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('backend did not start')), 20_000);
  backend.stdout.on('data', (d) => { if (String(d).includes('Press Ctrl+C')) { clearTimeout(timer); resolve(); } });
  backend.on('exit', (c) => reject(new Error(`backend exited ${c}`)));
});
const html = readFileSync(join(here, 'dist/index.html'));
const server = createServer((_, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html); }).listen(PAGE_PORT, '127.0.0.1');
const browser = await chromium.launch(process.env.E2E_BROWSER_PATH ? { executablePath: process.env.E2E_BROWSER_PATH, args: ['--no-sandbox'] } : {});
let failed = false;
try {
  const page = await browser.newPage({ viewport: { width: 390, height: FULL_HEIGHT + 100 }, deviceScaleFactor: 1 });
  await page.addStyleTag({ content: '' }).catch(() => undefined);
  await page.goto(`http://127.0.0.1:${PAGE_PORT}/`);
  // Phone frame without the device bezel, as tall as the whole page: a full-page capture at 390 px.
  const frame = () => page.addStyleTag({ content: `#root{padding:0!important;display:block!important}.phone{width:390px!important;height:${FULL_HEIGHT}px!important;border-radius:0!important;box-shadow:none!important;border:0!important}.route-label{display:none}` });
  await frame();
  const phone = page.locator('.phone');
  const shot = async (name) => { await page.waitForTimeout(700); await phone.screenshot({ path: join(out, `${name}-390.png`) }); console.log(`  saved ${name}-390.png`); };
  const text = (t) => page.getByText(t, { exact: false }).first();
  const tab = (t) => page.locator('.tab', { hasText: t }).click();

  await page.getByRole('button', { name: 'Создать аккаунт' }).first().click();
  await page.getByLabel('Имя (необязательно)').fill('Анна');
  await page.getByLabel('Почта').fill(`anna.${Date.now()}@example.com`);
  await page.getByLabel('Пароль', { exact: true }).fill('future-finance-1');
  await page.getByRole('button', { name: 'Создать аккаунт' }).last().click();
  await text('Демо-счёт').waitFor({ timeout: 15_000 });
  await text('Bitcoin').waitFor({ timeout: 15_000 });
  await shot('home');

  await tab('Рынки');
  await text('Ethereum').waitFor({ timeout: 15_000 });
  await shot('markets');

  // Trade: open from the coin page as the e2e does, make one demo purchase so lists are not empty.
  await text('Bitcoin').click();
  await page.getByRole('button', { name: 'Торговать · DEMO' }).first().click();
  await page.getByText('LIVE', { exact: true }).first().waitFor({ timeout: 15_000 });
  await page.getByLabel('Количество, BTC').fill('0.01');
  await page.getByRole('button', { name: 'Купить BTC' }).click();
  await page.getByRole('alertdialog').waitFor();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Купить' }).click();
  await text('Исполнена').waitFor({ timeout: 10_000 });
  await shot('trade');

  await tab('Сервисы');
  await page.getByRole('button', { name: 'Портфель DEMO', exact: true }).click();
  await text('Распределение').waitFor({ timeout: 15_000 });
  await shot('portfolio');

  await tab('Сервисы');
  await page.getByRole('button', { name: 'Профиль', exact: true }).click();
  await page.getByRole('button', { name: 'AI Assistant' }).first().click();
  await text('Разберёмся вместе').waitFor({ timeout: 10_000 });
  await page.getByRole('button', { name: 'Что такое спред и почему цена покупки выше?' }).click();
  await text('Это ответ локальной имитации').waitFor({ timeout: 15_000 });
  await shot('assistant');
  await page.getByRole('button', { name: 'Назад' }).click();
  await tab('Сервисы');
  await page.getByRole('button', { name: 'Профиль', exact: true }).click();
  await text('Уведомления').waitFor({ timeout: 10_000 });
  await shot('profile');
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  await browser.close();
  server.close();
  backend.kill();
}
process.exit(failed ? 1 : 0);
