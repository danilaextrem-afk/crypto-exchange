// Runs the browser WebAuthn ceremonies against the real loopback server and Expo export.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { base32Decode, hotp, totpStep } from '../../backend/src/security/totp.ts';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, '../web-preview/e2e.mjs'));
const { chromium } = require('playwright');
// Chromium treats localhost as a secure development context for WebAuthn.
const port = '8098';
const origin = `http://localhost:${port}`;
const email = 'passkey-e2e@example.com';
const password = 'passkey-loopback-2026';
const data = mkdtempSync(join(tmpdir(), 'veltrix-passkey-web-'));
const server = spawn(process.execPath, ['--experimental-strip-types', 'src/dev/run-fake.ts'], {
  cwd: resolve(here, '../../backend'),
  env: {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: port,
    DATABASE_PATH: join(data, 'passkeys.db'),
    WEB_DIST_DIR: resolve(process.env.VELTRIX_WEB_DIST ?? join(here, 'dist')),
    WEB_COOKIE_SECURE: 'false',
    EMAIL_VERIFICATION: 'off',
    PASSWORD_SCRYPT_COST: '14',
    LOG_LEVEL: 'warn',
    REMOTE_BACKUP: 'off',
    LIVE_TRADING_ENABLED: 'false',
    PASSKEYS: 'on',
    PASSKEY_RP_ID: 'localhost',
    PASSKEY_ORIGINS: origin,
  },
  stdio: ['ignore', 'pipe', 'inherit'],
});
let browser;
try {
  await new Promise((ready, fail) => {
    let output = '';
    const timeout = setTimeout(() => fail(new Error('Passkey loopback server did not start')), 20_000);
    server.stdout.on('data', chunk => {
      output += String(chunk);
      if (output.includes('Press Ctrl+C')) { clearTimeout(timeout); ready(); }
    });
    server.once('exit', code => { clearTimeout(timeout); fail(new Error('Passkey server exited: ' + code)); });
    server.once('error', error => { clearTimeout(timeout); fail(error); });
  });
  browser = await chromium.launch(process.env.E2E_BROWSER_PATH
    ? { executablePath: process.env.E2E_BROWSER_PATH, args: ['--no-sandbox'] }
    : {});
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2', transport: 'internal', hasResidentKey: true,
      hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true,
    },
  });
  const button = name => page.getByRole('button', { name, exact: true });
  const field = name => page.getByLabel(name, { exact: true });

  await page.goto(origin + '/register');
  await field('Почта').fill(email);
  await field('Пароль').fill(password);
  await button('Создать аккаунт').last().click();
  await page.waitForURL(origin + '/');

  await page.goto(origin + '/settings');
  await button('Добавить ключ доступа').click();
  await field('Пароль от аккаунта').fill(password);
  await field('Название (необязательно)').fill('Chromium test key');
  await button('Создать ключ').click();
  await page.getByText('Chromium test key', { exact: true }).waitFor();
  const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
  assert.equal(credentials.length, 1);
  assert.equal(credentials[0].rpId, 'localhost');
  assert.equal(credentials[0].isResidentCredential, true);

  const headers = { 'x-veltrix-client': 'VeltriX web' };
  const enrollment = await context.request.post(origin + '/v1/me/mfa/setup', { headers, data: { password } });
  assert.equal(enrollment.status(), 200);
  const { secret } = (await enrollment.json()).data;
  const enrolled = await context.request.post(origin + '/v1/me/mfa/enable', {
    headers, data: { code: hotp(base32Decode(secret), totpStep(Date.now())) },
  });
  assert.equal(enrolled.status(), 200);

  async function signOutForNextCeremony() {
    // Revoke the current cookie; reload to start a fresh UI session.
    const response = await context.request.post(origin + '/v1/auth/logout', { headers, data: {} });
    assert.ok(response.ok());
    assert.equal((await context.cookies()).some(cookie => cookie.name === 'vx_session'), false);
    await page.goto(origin + '/login');
  }

  await signOutForNextCeremony();
  await button('Войти с ключом доступа').click();
  await page.waitForURL(origin + '/');
  assert.equal((await context.request.get(origin + '/v1/me', { headers })).status(), 200);

  await signOutForNextCeremony();
  await field('Почта').fill(email);
  await field('Пароль').fill(password);
  await button('Войти').click();
  await field('Код из приложения').waitFor();
  await button('Подтвердить ключом доступа').click();
  await page.waitForURL(origin + '/');

  await page.goto(origin + '/settings');
  await page.getByText('Chromium test key', { exact: true }).waitFor();
  await button('Удалить').click();
  await field('Пароль от аккаунта').fill(password);
  await button('Удалить').click();
  await page.getByText('Ключей доступа пока нет.', { exact: true }).waitFor();
  await signOutForNextCeremony();
  const refused = page.waitForResponse(response => new URL(response.url()).pathname === '/v1/auth/passkey'
    && response.request().method() === 'POST');
  await button('Войти с ключом доступа').click();
  assert.ok(!(await refused).ok(), 'A deleted credential still authenticated');
  assert.equal((await context.request.get(origin + '/v1/me', { headers })).status(), 401);
  assert.deepEqual(errors, []);
  console.log('Chromium WebAuthn passed: enrollment, passwordless sign-in, MFA, deletion and denial after deletion.');
} finally {
  await browser?.close();
  if (server.exitCode === null && server.signalCode === null && server.pid !== undefined) {
    server.kill();
    await once(server, 'exit');
  }
  rmSync(data, { force: true, recursive: true });
}
