// Tests caller-owned orders and balances against the real independent Spot loopback sandbox.
// Run after the web export; VELTRIX_SANDBOX_BACKEND points at an installed backend supporting #38.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const require = createRequire(join(root, 'tools/web-preview/e2e.mjs'));
const { chromium } = require('playwright');
const backend = resolve(process.env.VELTRIX_SANDBOX_BACKEND ?? join(root, 'backend'));
const dist = resolve(process.env.VELTRIX_WEB_DIST ?? join(here, 'dist'));
const width = Number(process.env.VELTRIX_SPOT_VIEWPORT_WIDTH ?? '390');
const screenshot = resolve(process.env.VELTRIX_SPOT_SCREENSHOT ?? join(root, 'artifacts/browser/site/VeltriX-Independent-Spot-Account.png'));
const dir = mkdtempSync(join(tmpdir(), 'veltrix-spot-web-'));
let runner;
let browser;

async function responseJson(response, status) {
  assert.equal(response.status, status);
  const payload = await response.json();
  assert.equal(payload.ok, true);
  return payload.data;
}

try {
  // The fake runner uses a relative sandbox database path; isolate it even when a checkout has its own data.
  symlinkSync(join(backend, 'src'), join(dir, 'src'), 'dir');
  runner = spawn(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', 'src/dev/run-fake.ts'], {
    cwd: dir,
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0', INDEPENDENT_SPOT_SANDBOX: '1', LIVE_TRADING_ENABLED: 'false',
      WEB_DIST_DIR: dist, WEB_COOKIE_SECURE: 'false', PASSWORD_SCRYPT_COST: '14', LOG_LEVEL: 'warn' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  runner.stderr.on('data', (data) => process.stderr.write(data));
  const port = await new Promise((ok, no) => {
    let output = '';
    const timeout = setTimeout(() => no(new Error('Independent loopback runner did not start')), 20_000);
    runner.stdout.on('data', (data) => {
      output += String(data);
      const match = /Independent sandbox markets: curl http:\/\/127\.0\.0\.1:(\d+)\/v1\/exchange\/markets/.exec(output);
      if (match) { clearTimeout(timeout); ok(match[1]); }
    });
    runner.once('exit', (code) => { clearTimeout(timeout); no(new Error(`Loopback runner exited: ${code}`)); });
    runner.once('error', (error) => { clearTimeout(timeout); no(error); });
  });
  const base = `http://127.0.0.1:${port}`;
  const ordersPath = '/v1/exchange/spot/orders';
  const accountsPath = '/v1/exchange/accounts';
  const pass = 'sandbox-test-pass-2026';
  async function post(path, body, token, status) {
    return responseJson(await fetch(base + path, { method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    }), status);
  }
  async function register(email) {
    return (await post('/v1/auth/register', { email, password: pass }, undefined, 201)).session.token;
  }
  async function place(token, id, price) {
    const accepted = await post(ordersPath, {
      clientRequestId: id, symbol: 'BTCUSDT', type: 'LIMIT', side: 'SELL',
      limitPrice: price, quantity: '0.012', timeInForce: 'GTC',
    }, token, 202);
    for (let attempt = 0; attempt < 30; attempt++) {
      const receipt = await responseJson(await fetch(base + '/v1/exchange/spot/commands/' + accepted.sequence,
        { headers: { authorization: `Bearer ${token}` } }), 200);
      if (receipt.state === 'PROCESSED') {
        assert.ok(receipt.result.orderId);
        return String(receipt.result.orderId);
      }
      await sleep(100);
    }
    assert.fail('Sandbox command did not commit');
  }
  const alice = 'alice-spot-account@example.com';
  const bob = 'bob-spot-account@example.com';
  const aliceToken = await register(alice);
  const bobToken = await register(bob);
  const own = [];
  for (let i = 1; i <= 6; i++) own.push(await place(aliceToken, 'alice-spot-order-' + i, '45000.0' + i));
  const other = await place(bobToken, 'bob-spot-private-order', '49000.01');
  browser = await chromium.launch(process.env.E2E_BROWSER_PATH
    ? { executablePath: process.env.E2E_BROWSER_PATH, args: ['--no-sandbox'] } : {});
  const errors = [];
  async function signIn(email, existingContext, existingPage) {
    const context = existingContext ?? await browser.newContext({
      viewport: { width, height: 844 }, deviceScaleFactor: 1, locale: 'ru-RU', hasTouch: true, isMobile: true,
    });
    const page = existingPage ?? await context.newPage();
    if (!existingPage) page.on('pageerror', (err) => errors.push(err.message));
    await page.goto(base);
    await page.getByRole('button', { name: 'У меня есть аккаунт' }).click();
    await page.getByLabel('Почта').fill(email);
    await page.getByLabel('Пароль', { exact: true }).fill(pass);
    await page.getByRole('button', { name: 'Войти', exact: true }).last().click();
    await page.getByRole('tab', { name: /Торговля/ }).click({ timeout: 20_000 });
    return { context, page };
  }
  const a = await signIn(alice);
  const panel = a.page.getByTestId('independent-spot-account');
  const orders = panel.getByTestId('independent-spot-orders');
  const balances = panel.getByTestId('independent-spot-balances');
  const order = (target, id) => target.getByTestId('independent-spot-order-' + id);
  await order(orders, own[5]).waitFor();
  await order(orders, own[1]).waitFor();
  assert.equal(await order(orders, own[0]).count(), 0, 'Initial page did not enforce limit');
  assert.equal(await order(orders, other).count(), 0, 'Another account appeared in history');
  await order(orders, own[5]).getByText(/^45[\s\u202f]000,06$/).waitFor();
  await order(orders, own[5]).getByText('0,012', { exact: true }).first().waitFor();
  const ledger = await responseJson(await fetch(base + accountsPath, { headers: { authorization: `Bearer ${aliceToken}` } }), 200);
  const btc = ledger.balances.find((item) => item.asset === 'BTC');
  assert.equal(btc.locked, '0.072');
  const btcBalance = balances.getByTestId('spot-balance-BTC');
  await btcBalance.getByText('BTC', { exact: true }).waitFor();
  await btcBalance.getByText(btc.locked.replace('.', ','), { exact: true }).waitFor();
  await btcBalance.getByText(btc.available.replace('.', ','), { exact: true }).waitFor();

  const pagination = a.page.waitForRequest((req) => new URL(req.url()).pathname === ordersPath &&
    new URL(req.url()).searchParams.has('before'));
  await orders.getByRole('button', { name: 'Показать ещё' }).click();
  const page2 = await pagination;
  assert.ok(/^\d+$/.test(new URL(page2.url()).searchParams.get('before')), 'Opaque cursor was not preserved');
  await order(orders, own[0]).waitFor();
  for (const id of own) assert.equal(await order(orders, id).count(), 1);
  assert.equal(await order(orders, other).count(), 0);
  const overflow = await a.page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  assert.equal(overflow, false);
  mkdirSync(dirname(screenshot), { recursive: true });
  const firstDetails = panel.getByTestId('independent-spot-order-details-' + own[5]);
  const secondDetails = panel.getByTestId('independent-spot-order-details-' + own[4]);
  const firstToggle = order(orders, own[5]).getByRole('button', { name: /^BTCUSDT,/ });
  assert.equal(await firstToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(await firstDetails.count(), 0);
  await firstToggle.press('Enter');
  await firstDetails.getByText('Исполнено', { exact: true }).waitFor();
  assert.equal(await firstToggle.getAttribute('aria-expanded'), 'true');
  await order(orders, own[4]).getByRole('button', { name: /^BTCUSDT,/ }).click();
  await secondDetails.getByText('Остаток', { exact: true }).waitFor();
  assert.equal(await firstDetails.count(), 0);
  await order(orders, own[4]).getByRole('button', { name: /^BTCUSDT,/ }).click();
  assert.equal(await secondDetails.count(), 0);
  await balances.getByRole('heading', { name: 'Тестовые балансы' })
    .evaluate((node) => node.scrollIntoView({ block: 'center' }));
  await panel.evaluate((node) => node.scrollIntoView({ block: 'start' }));
  await a.page.screenshot({ path: screenshot });

  // FIFO accounting is an explicit private read, not the paginated executions request.
  let accountingReads = 0;
  a.page.on('request', request => {
    if (new URL(request.url()).pathname === '/v1/exchange/spot/accounting-evidence') accountingReads++;
  });
  await panel.getByRole('button', { name: 'Показать себестоимость и P&L' }).click();
  const accounting = panel.getByTestId('independent-spot-accounting');
  await accounting.getByRole('button', { name: 'Рассчитать P&L' }).waitFor();
  assert.equal(accountingReads, 0, 'Opening the panel performed an unsolicited private read');
  await accounting.getByRole('button', { name: 'Рассчитать P&L' }).click();
  const accountingReport = accounting.getByTestId('independent-spot-accounting-report');
  await accountingReport.getByText('Неизвестная стоимость не равна нулю', { exact: false }).waitFor();
  await accountingReport.getByText('1 BTC', { exact: true }).waitFor();
  await accountingReport.getByText('Недоступно', { exact: true }).waitFor();
  assert.equal(accountingReads, 1);
  console.log('PASS: caller requested FIFO report; unknown signup basis not treated as zero.');

  async function signOut(page) {
    await page.getByRole('tab', { name: /Сервисы/ }).click();
    await page.getByRole('button', { name: 'Профиль', exact: true }).click();
    await page.getByRole('button', { name: /Выйти/ }).first().click();
    const confirm = page.getByRole('alertdialog');
    if (await confirm.isVisible().catch(() => false)) {
      await confirm.getByRole('button', { name: /Выйти/ }).last().click();
    }
    await page.getByRole('button', { name: 'У меня есть аккаунт' }).waitFor();
  }
  await signOut(a.page);
  assert.equal(await panel.count(), 0, 'Private panel remained visible after sign-out');
  assert.equal((await a.context.cookies(base)).some((c) => c.name === 'vx_session' && c.value !== ''), false);
  const b = await signIn(bob, a.context, a.page);
  assert.equal(await b.page.getByTestId('independent-spot-accounting-report').count(), 0, 'Private FIFO report survived account switch');
  const bobOrders = b.page.getByTestId('independent-spot-orders');
  await order(bobOrders, other).waitFor();
  for (const id of own) assert.equal(await order(bobOrders, id).count(), 0, 'Owner isolation violated');

  // Drop the first response after the sandbox has accepted the request.
  const form = b.page.getByTestId('sandbox-limit-form');
  await form.getByLabel('Лимитная цена').fill('42000,01');
  await form.getByLabel('Количество в заявке').fill('0,002');
  const requests = [];
  await b.page.route('**/v1/exchange/spot/orders', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    requests.push(route.request().postDataJSON());
    if (requests.length === 1) {
      const accepted = await route.fetch();
      assert.equal(accepted.status(), 202);
      return route.abort('failed');
    }
    return route.continue();
  });
  await form.getByRole('button', { name: 'Отправить тестовую заявку' }).click();
  await form.getByText(/Результат не подтверждён/).waitFor();
  await form.getByRole('button', { name: 'Проверить результат' }).click();
  await form.getByText(/№ .*: Неисполненный остаток размещён в стакане/).waitFor();
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0], requests[1]);
  assert.equal(requests[0].limitPrice, '42000.01');
  assert.equal(requests[0].quantity, '0.002');
  const newOrder = bobOrders.getByRole('button', { name: /BTCUSDT, Покупка, цена 42000.01/ });
  await newOrder.waitFor();
  assert.equal(await newOrder.count(), 1);
  await b.page.getByTestId('independent-spot-balances').getByText('84,00002', { exact: true }).waitFor();
  await form.scrollIntoViewIfNeeded();
  await b.page.screenshot({ path: join(dirname(screenshot), 'VeltriX-Test-Limit-Order.png') });
  console.log('PASS: real sandbox accepted one limit order after response loss; balance and history refreshed.');
  const privateSell = /BTCUSDT, Продажа, цена 51000.03, объём 0.007/;
  await form.getByRole('button', { name: 'Продажа', exact: true }).click();
  await form.getByLabel('Лимитная цена').fill('51000,03');
  await form.getByLabel('Количество в заявке').fill('0,007');
  await form.getByRole('button', { name: 'Отправить тестовую заявку' }).click();
  await bobOrders.getByRole('button', { name: privateSell }).waitFor();
  assert.equal(await bobOrders.getByRole('button', { name: privateSell }).count(), 1);
  const bobBalances = b.page.getByTestId('independent-spot-balances');
  await bobBalances.getByText('0,019', { exact: true }).waitFor();
  await bobBalances.getByText('0,981', { exact: true }).waitFor();
  const readOwn = async (path, token) => responseJson(await fetch(base + path, {
    headers: { authorization: 'Bearer ' + token },
  }), 200);
  const bobLedger = await readOwn(accountsPath, bobToken);
  const bobBtc = bobLedger.balances.find((row) => row.asset === 'BTC');
  assert.deepEqual([bobBtc.locked, bobBtc.available], ['0.019', '0.981']);
  const bobHistory = await readOwn(ordersPath, bobToken);
  assert.equal(bobHistory.items.filter((row) => row.side === 'SELL' && row.limitPrice === '51000.03' && row.quantity === '0.007').length, 1);
  await bobOrders.scrollIntoViewIfNeeded();
  await b.page.screenshot({ path: join(dirname(screenshot), 'VeltriX-Sandbox-Sell.png') });
  const cancelRequests = [];
  await b.page.route('**/v1/exchange/spot/orders/*/cancel', async (route) => {
    cancelRequests.push([route.request().url(), route.request().postDataJSON()]);
    if (cancelRequests.length === 1) {
      assert.equal((await route.fetch()).status(), 202);
      return route.abort('failed');
    }
    return route.continue();
  });
  await bobOrders.getByRole('button', { name: privateSell }).click();
  const cancel = bobOrders.getByRole('button', { name: 'Отменить тестовую заявку' });
  await cancel.click();
  await bobOrders.getByRole('button', { name: 'Оставить заявку' }).click();
  assert.equal(cancelRequests.length, 0);
  await cancel.click();
  await bobOrders.getByRole('button', { name: 'Подтвердить отмену' }).click();
  await bobOrders.getByText(/Результат отмены не подтверждён/).waitFor();
  // The periodic owner snapshot may already show CANCELLED; keep the uncertain request retryable.
  await bobOrders.getByRole('button', { name: /51000.03.*Отменена/ }).waitFor();
  await bobOrders.getByRole('button', { name: 'Проверить отмену' }).click();
  await bobOrders.getByRole('button', { name: /51000.03.*Отменена/ }).waitFor();
  assert.equal(cancelRequests.length, 2);
  assert.deepEqual(cancelRequests[0], cancelRequests[1]);
  await bobBalances.getByText('0,012', { exact: true }).waitFor();
  await bobBalances.getByText('0,988', { exact: true }).waitFor();
  const afterCancel = (await readOwn(ordersPath, bobToken)).items.filter((row) => row.limitPrice === '51000.03');
  assert.equal(afterCancel.length, 1);
  assert.equal(afterCancel[0].status, 'CANCELLED');
  assert.equal(afterCancel[0].cancelledQuantity, '0.007');
  console.log('PASS: explicit cancellation, idempotent retry, terminal status and BTC refund.');
  const external = await register('external-spot-fill@example.com');
  await post(ordersPath, { clientRequestId: 'external-fill', symbol: 'BTCUSDT', type: 'LIMIT',
    side: 'SELL', limitPrice: '42000.01', quantity: '0.002', timeInForce: 'GTC' }, external, 202);
  // No refresh button: the other account's trade must update Bob's private history and locked balance.
  await bobOrders.getByRole('button', { name: /42000.01.*Исполнена/ }).waitFor();
  await bobBalances.getByText('0,989998', { exact: true }).waitFor();
  await b.page.getByTestId('spot-recent-trades').getByText('42000.01 USDT', { exact: true }).waitFor();
  await b.page.getByTestId('spot-hour-candles').getByText(/Закрытие 42000\.01 USDT/).waitFor();
  console.log('PASS: another account filled Bob’s resting order; private history and balance updated automatically.');

  await signOut(b.page);
  await signIn(alice, b.context, b.page);
  await balances.getByText('0,072', { exact: true }).waitFor();
  await balances.getByText('0,928', { exact: true }).waitFor();
  await order(orders, own[5]).waitFor();
  assert.equal(await orders.getByRole('button', { name: privateSell }).count(), 0);
  const aliceHistory = await readOwn(ordersPath, aliceToken);
  assert.deepEqual(aliceHistory.items.map((row) => row.id), [...own].reverse());
  console.log('PASS: one new SELL, BTC locked 0.019, BTC available 0.981; original Alice balances and history restored.');
  const emptyEmail = 'empty-spot-account@example.com';
  await register(emptyEmail);
  const e = await signIn(emptyEmail);
  await e.page.getByText('У вас пока нет спотовых заявок.', { exact: true }).waitFor();
  for (const id of [...own, other]) assert.equal(await order(e.page, id).count(), 0);
  // Returning from the empty watchlist should restore the unfiltered reference market.
  await e.page.getByRole('tab', { name: /Рынки/ }).click();
  const search = e.page.getByLabel('Поиск монет', { exact: true });
  const results = e.page.getByText(/^Найдено: [1-9][0-9]* из [1-9][0-9]* загруженных$/);
  await results.waitFor();
  const originalCount = await results.innerText();
  await e.page.getByRole('button', { name: 'Категория: Избранное' }).click();
  await search.fill('NO-SUCH-PAIR');
  await e.page.getByRole('button', { name: 'Показать все монеты', exact: true }).click();
  await e.page.screenshot({ path: join(dirname(screenshot), 'VeltriX-Watchlist-Return.png') });
  assert.equal(await search.inputValue(), '', 'All coins retained the watchlist query');
  await e.page.getByText(originalCount, { exact: true }).waitFor();
  console.log('PASS: empty watchlist action cleared the stale query and restored the original catalog count.');
  assert.deepEqual(errors, []);
  console.log('PASS: independent Spot authenticated balances, exact fields, real cursor pagination, empty history, three-account isolation and keyboard/touch order disclosure.');
} finally {
  await browser?.close();
  if (runner && runner.exitCode === null && runner.signalCode === null) {
    runner.kill();
    await once(runner, 'exit');
  }
  rmSync(dir, { recursive: true, force: true });
}
