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
  const email = 'notification-' + Date.now() + '@example.com';
  const password = 'notification-test-only-2026';
  const signup = await fetch(new URL('/v1/auth/register', origin), { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
  assert.equal(signup.status, 201);
  await page.goto(origin.href);
  await page.getByRole('button', { name: 'У меня есть аккаунт' }).click();
  await page.getByLabel('Почта').fill(email);
  await page.getByLabel('Пароль', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Войти', exact: true }).last().click();
  await page.getByRole('button', { name: 'Уведомления', exact: true }).click();
  const button = page.getByRole('button', { name: 'Прочитать все', exact: true });
  await button.waitFor();
  const list = async () => (await (await context.request.get(new URL('/v1/notifications', origin).href, { headers: { 'x-veltrix-client': 'VeltriX web' } })).json()).data;
  const before = await list();
  assert.ok(before.unreadCount > 0);
  const count = page.getByText('Непрочитанных: ' + before.unreadCount, { exact: true });
  await count.waitFor();
  const endpoint = '**/v1/notifications/read';
  await page.route(endpoint, route => route.fulfill({ status: 503, contentType: 'application/json',
    body: JSON.stringify({ ok: false, error: { code: 'UNAVAILABLE', message: 'Temporary failure' } }) }), { times: 1 });
  const failure = page.waitForResponse(response => response.url().endsWith('/notifications/read') && response.status() === 503);
  await button.click();
  await failure;
  assert.equal((await list()).unreadCount, before.unreadCount);
  await count.waitFor();
  const dir = resolve(process.env.VELTRIX_TEST_SHOTS ?? 'artifacts/notifications');
  await mkdir(dir, { recursive: true });
  await page.screenshot({ path: resolve(dir, 'read-failure.png') });
  await page.getByText('Не удалось отметить уведомления прочитанными.', { exact: true }).waitFor({ timeout: 4000 });
  await page.getByRole('button', { name: 'Повторить отметку' }).click();
  await page.getByText('Все уведомления прочитаны.', { exact: true }).waitFor();
  assert.equal((await list()).unreadCount, 0);
  assert.equal(await count.count(), 0);
  await page.screenshot({ path: resolve(dir, 'read-confirmed.png') });
  await page.reload();
  assert.equal((await list()).unreadCount, 0);
  console.log('PASS: unread count survived HTTP 503; retry was acknowledged by the sandbox and persisted after reload.');
} finally {
  await browser.close();
}
