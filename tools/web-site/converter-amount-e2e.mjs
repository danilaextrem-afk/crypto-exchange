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
  assert.equal(await input.inputValue(), '0.0012');

  await input.fill('+1\u202f234,56e-3');
  await input.blur();
  assert.equal(await input.inputValue(), '1.23456');
  const shots = resolve(process.env.VELTRIX_TEST_SHOTS ?? 'artifacts/converter');
  await mkdir(shots, { recursive: true });
  await page.screenshot({ path: resolve(shots, 'amount.png') });

  const alert = page.getByRole('alert').filter({ hasText: 'Сумма не изменена' });
  await input.fill('42');
  await input.fill('1e-19');
  await alert.filter({ hasText: 'До 15 цифр' }).waitFor();
  assert.equal(await input.inputValue(), '42');
  await input.fill('1,234e-3');
  await alert.filter({ hasText: 'Проверьте формат' }).waitFor();
  assert.equal(await input.inputValue(), '42');
  await page.screenshot({ path: resolve(shots, 'invalid.png') });

  await input.fill('');
  await alert.waitFor({ state: 'hidden' });
  await input.pressSequentially('12,5');
  assert.equal(await input.inputValue(), '12,5');
  await input.press('Backspace');
  assert.equal(await input.inputValue(), '12,');
  await input.fill('');
  assert.equal(await input.inputValue(), '');
  console.log('PASS: exact scientific and grouped amounts, invalid input preserves the amount, and typing and deletion work.');
} finally {
  await browser.close();
}
