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
  const email = 'price-alert-' + Date.now() + '@example.com';
  const password = 'price-alert-test-only-2026';
  const signup = await fetch(new URL('/v1/auth/register', origin), { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
  assert.equal(signup.status, 201);
  const token = (await signup.json()).data.session.token;
  const seeded = await fetch(new URL('/v1/alerts', origin), { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify({ coinId: 'bitcoin', name: 'Bitcoin', symbol: 'btc', condition: 'above', targetPrice: '100000' }) });
  assert.equal(seeded.status, 201);
  const alertId = (await seeded.json()).data.alert.id;
  await page.goto(origin.href);
  await page.getByRole('button', { name: 'У меня есть аккаунт' }).click();
  await page.getByLabel('Почта').fill(email);
  await page.getByLabel('Пароль', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Войти', exact: true }).last().click();
  await page.route('**/v1/alerts', route => route.abort('connectionfailed'), { times: 1 });
  await page.getByRole('button', { name: 'Оповещения', exact: true }).click();
  const error = page.getByRole('alert').filter({ hasText: 'Не удалось загрузить оповещения' });
  const empty = page.getByText('Оповещений пока нет', { exact: true });
  await error.or(empty).first().waitFor();
  const shots = resolve(process.env.VELTRIX_TEST_SHOTS ?? 'artifacts/price-alerts');
  await mkdir(shots, { recursive: true });
  await page.screenshot({ path: resolve(shots, 'initial-failure.png') });
  assert.equal(await empty.count(), 0, 'Failed initial GET incorrectly rendered a confirmed empty list');
  await error.waitFor();
  const response = page.waitForResponse(r => new URL(r.url()).pathname === '/v1/alerts' && r.request().method() === 'GET');
  await page.getByRole('button', { name: 'Повторить загрузку оповещений' }).click();
  const recovered = await response;
  assert.equal(recovered.status(), 200);
  const rows = (await recovered.json()).data.alerts;
  assert.deepEqual(rows.map(row => row.id), [alertId]);
  await page.getByRole('button', { name: /^Bitcoin, btc$/i }).waitFor();
  assert.equal(await error.count(), 0);
  await page.screenshot({ path: resolve(shots, 'recovered.png') });
  console.log('PASS: interrupted initial list read recovered the same saved alert from the loopback server.');
} finally {
  await browser.close();
}
