// Runs against the current loopback suite's backend and Expo export.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { base32Decode, hotp, totpStep } from '../../backend/src/security/totp.ts';

const require = createRequire(new URL('../web-preview/e2e.mjs', import.meta.url));
const { chromium } = require('playwright');
const origin = new URL(process.env.VELTRIX_TEST_ORIGIN ?? 'http://127.0.0.1:8080');
assert.equal(origin.hostname, '127.0.0.1');
assert.equal(origin.protocol, 'http:');

const email = 'staff-recovery@example.com';
const password = 'loopback-staff-fixture-2026';
const headers = { 'x-veltrix-client': 'VeltriX web' };
const browser = await chromium.launch();
try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  async function post(path, data, status) {
    const response = await context.request.post(new URL(path, origin).href, { headers, data });
    assert.equal(response.status(), status, path);
    return (await response.json()).data;
  }

  await post('/v1/auth/register', { email, password }, 201);
  await page.goto(origin.href);
  await page.evaluate(() => localStorage.setItem('veltrix.session.v1', 'cookie'));
  const adminUrl = new URL('/admin', origin).href;
  await page.goto(adminUrl);
  await page.getByText(/включите двухфакторный вход/).waitFor();
  await page.getByRole('button', { name: 'Открыть настройки' }).click();
  await page.waitForURL(/\/settings$/);

  const { secret } = await post('/v1/me/mfa/setup', { password }, 200);
  const enrollmentStep = totpStep(Date.now());
  await post('/v1/me/mfa/enable', { code: hotp(base32Decode(secret), enrollmentStep) }, 200);

  const refusal = page.waitForResponse((response) =>
    new URL(response.url()).pathname === '/v1/admin/me' && response.request().method() === 'GET');
  await page.getByRole('button', { name: 'Назад', exact: true }).click();
  await page.waitForURL(adminUrl);
  const rejected = await refusal;
  assert.equal(rejected.status(), 403);
  assert.equal((await rejected.json()).error.details.reason, 'STRONG_AUTH_REQUIRED');
  await page.getByText(/Войдите снова с кодом из приложения-аутентификатора/).waitFor();
  assert.equal((await context.request.get(new URL('/v1/me', origin).href, { headers })).status(), 200);
  await page.getByRole('button', { name: 'Выйти и войти снова' }).click();
  await page.getByRole('button', { name: 'У меня есть аккаунт' }).click();
  await page.getByLabel('Почта', { exact: true }).fill(email);
  await page.getByLabel('Пароль', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Войти', exact: true }).click();

  const code = page.getByLabel('Код из приложения', { exact: true });
  await code.waitFor();
  const loginStep = Math.max(totpStep(Date.now()), enrollmentStep + 1);
  await code.fill(hotp(base32Decode(secret), loginStep));
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  await page.waitForURL(origin.href);

  const granted = page.waitForResponse((response) =>
    new URL(response.url()).pathname === '/v1/admin/me' && response.request().method() === 'GET');
  await page.goto(adminUrl);
  assert.equal((await granted).status(), 200);
  await page.getByText(/Роли:.*Администратор/i).waitFor();
  assert.deepEqual(pageErrors, []);
  console.log('Staff MFA recovery passed in Chromium at 390 × 844');
} finally {
  await browser.close();
}
