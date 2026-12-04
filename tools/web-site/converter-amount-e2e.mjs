// Run against a fresh, loopback-only fake runner serving the exported Expo website.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const origin = new URL(process.env.VELTRIX_TEST_ORIGIN);
assert.equal(origin.hostname, '127.0.0.1');
const { chromium } = createRequire(new URL('../web-preview/e2e.mjs', import.meta.url))('playwright');
const browser = await chromium.launch({ executablePath: process.env.E2E_BROWSER_PATH });
try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  const email = 'converter-' + Date.now() + '@example.com';
  const password = 'converter-test-only-2026';
  const signup = await fetch(new URL('/v1/auth/register', origin), { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
  assert.equal(signup.status, 201);
  const token = (await signup.json()).data.session.token;
  await page.goto(origin.href);
  await page.getByRole('button', { name: 'У меня есть аккаунт' }).click();
  await page.getByLabel('Почта').fill(email);
  await page.getByLabel('Пароль', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Войти', exact: true }).last().click();
  await page.route(/^https?:/, route => new URL(route.request().url()).origin === origin.origin ? route.continue() : route.abort());
  await page.getByRole('button', { name: 'Конвертер', exact: true }).click();
  const input = page.getByLabel(/^Сумма в /);
  await input.fill('1,2e-3');
  await input.blur();
  const actual = await input.inputValue();
  const shots = resolve(process.env.VELTRIX_TEST_SHOTS ?? 'artifacts/converter');
  await mkdir(shots, { recursive: true });
  await page.screenshot({ path: resolve(shots, 'amount.png') });
  assert.equal(actual, '0.0012');
  const result = page.locator('[aria-label^="Результат:"]');
  await result.waitFor({ state: 'visible', timeout: 15000 });
  const previous = await result.getAttribute('aria-label');
  assert.ok(previous?.includes('USD'));
  await input.fill('1e-19');
  await input.blur();
  assert.equal(await input.inputValue(), '');
  await page.locator('[aria-label="Введите сумму для расчёта"]').waitFor({ state: 'visible' });
  assert.equal(await result.count(), 0, 'a previous conversion must not remain after rejecting input');
  await page.screenshot({ path: resolve(shots, 'invalid-amount.png') });
  await input.fill('42');
  await input.blur();
  await result.waitFor({ state: 'visible' });
  assert.equal(await input.inputValue(), '42');
  console.log('PASS: valid exponent, rejected exponent clears the old conversion, and normal entry works again');
} finally {
  await browser.close();
}
