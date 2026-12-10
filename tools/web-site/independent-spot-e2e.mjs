// Tests the Expo web export against the real independent Spot engine in an isolated loopback sandbox.
// Run after the web export; VELTRIX_SANDBOX_BACKEND points at an installed backend supporting explicit multi-market sandbox mode.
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
const screenshot = resolve(process.env.VELTRIX_SPOT_SCREENSHOT ?? join(root, 'artifacts/browser/site/VeltriX-Independent-Spot.png'));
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
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0', INDEPENDENT_SPOT_SANDBOX: '1', INDEPENDENT_SPOT_MULTI_MARKET: '1', LIVE_TRADING_ENABLED: 'false',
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
  const bookPath = '/v1/exchange/markets/BTCUSDT/book';
  const empty = await responseJson(await fetch(base + bookPath), 200);
  assert.deepEqual(empty.bids, []);
  assert.deepEqual(empty.asks, []);

  browser = await chromium.launch(process.env.E2E_BROWSER_PATH
    ? { executablePath: process.env.E2E_BROWSER_PATH, args: ['--no-sandbox'] } : {});
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ru-RU', deviceScaleFactor: 1, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  let disconnectBook = false;
  let closeBook;
  await page.routeWebSocket('**/ws', (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      const request = typeof message === 'string' ? JSON.parse(message) : null;
      if (request?.op === 'subscribe' && request.channel === 'spot_market') {
        closeBook = () => Promise.all([socket.close(), server.close()]);
        if (disconnectBook) { void closeBook(); return; }
      }
      server.send(message);
    });
  });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  // An isolated web account through the app UI, not a localStorage shortcut.
  await page.goto(base);
  await page.getByRole('button', { name: 'Открыть демо-счёт' }).first().click();
  await page.getByLabel('Почта').fill('independent-web@example.com');
  await page.getByLabel('Пароль', { exact: true }).fill('sandbox-test-pass-2026');
  await page.getByRole('button', { name: 'Создать аккаунт' }).last().click();
  await page.getByRole('tab', { name: /Торговля/ }).waitFor({ timeout: 20_000 });

  const requests = [];
  const pageOnlyGets = (request) => {
    const path = new URL(request.url()).pathname;
    if (/^\/v1\/(demo|live|market|exchange)\//.test(path)) requests.push([request.method(), path]);
  };
  page.on('request', pageOnlyGets);
  await page.getByRole('tab', { name: /Торговля/ }).click();
  const trades = page.getByTestId('spot-recent-trades');
  await trades.getByText('По этой паре пока нет сделок.').waitFor();
  const chart = page.getByTestId('spot-hour-candles');
  await chart.getByText('За 24 часа сделок не было.').waitFor();
  const book = page.getByTestId('independent-spot-book');
  await book.getByText('В стакане пока нет заявок.', { exact: true }).waitFor();
  await book.getByText('Поток подключён', { exact: true }).waitFor();
  await page.getByText('Тестовая среда', { exact: true }).waitFor();

  // A real committed test order from a separate loopback-only account, seeded by the sandbox.
  const post = (path, body, token) => fetch(base + path, { method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body) });
  const seller = await responseJson(await post('/v1/auth/register', {
    email: 'independent-seller@example.com', password: 'sandbox-test-pass-2026',
  }), 201);
  const ticket = await responseJson(await post('/v1/exchange/spot/orders', {
    clientRequestId: 'independent-web-book-sell', symbol: 'BTCUSDT', type: 'LIMIT', side: 'SELL',
    limitPrice: '45000.01', quantity: '0.123', timeInForce: 'GTC',
  }, seller.session.token), 202);
  for (let attempt = 0; attempt < 30; attempt++) {
    const receipt = await responseJson(await fetch(base + '/v1/exchange/spot/commands/' + ticket.sequence, {
      headers: { authorization: `Bearer ${seller.session.token}` },
    }), 200);
    if (receipt.state === 'PROCESSED') {
      assert.ok(receipt.result.orderId);
      break;
    }
    await sleep(100);
  }
  // No refresh click: depth must arrive from the independent WebSocket stream.
  await book.getByText('45000.01', { exact: true }).waitFor();
  await book.getByText('0.123', { exact: true }).waitFor();
  await book.getByTestId('spot-depth-20').click();
  assert.equal(await book.getByTestId('spot-depth-20').getAttribute('aria-selected'), 'true');
  await book.getByText('Видимый объём: 0.123 BTC · 1 из 1 уровней').waitFor();
  await book.getByTestId('spot-depth-spread').getByText('Недостаточно заявок с обеих сторон').waitFor();
  const fits = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  assert.ok(fits, 'Independent spot overflowed the phone viewport');
  mkdirSync(dirname(screenshot), { recursive: true });
  await page.screenshot({ path: screenshot });

  await page.route(base + bookPath, (route) => route.fulfill({ status: 503,
    json: { ok: false, error: { code: 'FEATURE_DISABLED', message: 'Unavailable' } } }));
  await page.getByRole('button', { name: 'Обновить рынок VeltriX' }).click();
  await page.getByText('Не удалось получить стакан VeltriX.', { exact: true }).waitFor();
  assert.equal(await book.count(), 0, 'Unavailable transport retained stale or fake book');
  await page.unroute(base + bookPath);
  await page.getByRole('button', { name: 'Повторить подключение стакана' }).click();
  await book.getByText('45000.01', { exact: true }).waitFor();
  await book.getByText('Поток подключён', { exact: true }).waitFor();

  // Drop the transport itself, then allow real connections again. A new snapshot must
  // recover the book without refreshing the screen or replacing any server responses.
  disconnectBook = true;
  await closeBook();
  await page.getByText('Связь потеряна. Восстанавливаем стакан…', { exact: true }).waitFor();
  assert.equal(await book.count(), 0, 'Disconnected stream retained a stale book');
  disconnectBook = false;
  await book.getByText('Поток подключён', { exact: true }).waitFor();
  await book.getByText('45000.01', { exact: true }).waitFor();
  console.log('PASS: reconnect restored the authoritative Spot book without a manual refresh.');

  const buyer = await responseJson(await post('/v1/auth/register', {
    email: 'independent-buyer@example.com', password: 'sandbox-test-pass-2026',
  }), 201);
  await responseJson(await post('/v1/exchange/spot/orders', {
    clientRequestId: 'independent-web-trades-buy', symbol: 'BTCUSDT', type: 'LIMIT', side: 'BUY',
    limitPrice: '45000.01', quantity: '0.001', timeInForce: 'GTC',
  }, buyer.session.token), 202);
  const tradesUrl = base + '/v1/exchange/markets/BTCUSDT/trades?limit=10';
  let fill;
  for (let attempt = 0; attempt < 50 && !fill; attempt++) {
    [fill] = (await responseJson(await fetch(tradesUrl), 200)).items;
    if (!fill) await sleep(100);
  }
  assert.ok(fill, 'Local matching engine did not publish the fill');
  assert.equal(fill.price, '45000.01');
  assert.equal(fill.quantity, '0.001');
  await page.route(tradesUrl, route => route.abort('connectionfailed'));
  await page.getByRole('button', { name: 'Обновить рынок VeltriX' }).click();
  await trades.getByRole('alert').waitFor();
  assert.equal(await trades.getByText('По этой паре пока нет сделок.').count(), 0);
  await page.unroute(tradesUrl);
  await trades.getByRole('button', { name: 'Повторить загрузку сделок' }).click();
  await trades.getByText(fill.price + ' USDT', { exact: true }).waitFor();
  await trades.getByText(fill.quantity + ' BTC', { exact: true }).waitFor();
  await trades.getByText('Покупка', { exact: true }).waitFor();
  await trades.screenshot({ path: screenshot.replace(/\.png$/, '-trades.png') });

  // A lower resting ask supplies a second, distinct execution price.
  for (const [side, token] of [['SELL', seller.session.token], ['BUY', buyer.session.token]]) {
    const command = await responseJson(await post('/v1/exchange/spot/orders', {
      clientRequestId: 'candle-second-' + side, symbol: 'BTCUSDT', side, type: 'LIMIT',
      limitPrice: '44000.02', quantity: '0.002', timeInForce: 'GTC',
    }, token), 202);
    for (let i = 0; i < 50; i++) {
      const receipt = await responseJson(await fetch(base + '/v1/exchange/spot/commands/' + command.sequence,
        { headers: { authorization: 'Bearer ' + token } }), 200);
      if (receipt.state === 'PROCESSED') { assert.ok(receipt.result.orderId); break; }
      assert.ok(i < 49);
      await sleep(100);
    }
  }
  const candleUrl = base + '/v1/exchange/markets/BTCUSDT/candles?interval=1h&limit=24';
  const hours = (await responseJson(await fetch(candleUrl), 200)).candles;
  const fills = (await responseJson(await fetch(tradesUrl), 200)).items;
  assert.equal(fills.length, 2);
  assert.equal(fills[0].price, '44000.02');
  if (hours.length === 1) {
    const {open,high,low,close,volume} = hours[0];
    assert.deepEqual([open,high,low,close,volume], ['45000.01','45000.01','44000.02','44000.02','0.003']);
  } else {
    assert.equal(hours.length, 2);
    for (const [i, c] of hours.entries()) {
      const f = fills[1-i];
      assert.deepEqual([c.open,c.high,c.low,c.close,c.volume], [f.price,f.price,f.price,f.price,f.quantity]);
    }
  }
  await page.route(candleUrl, route => route.abort('connectionfailed'));
  await page.getByRole('button', { name: 'Обновить рынок VeltriX' }).click();
  await chart.getByRole('alert').waitFor();
  await page.unroute(candleUrl);
  await chart.getByRole('button', { name: 'Повторить загрузку свечей' }).click();
  const last = hours.at(-1);
  const details = `Открытие ${last.open} · Максимум ${last.high} · Минимум ${last.low} · Закрытие ${last.close} USDT · Объём ${last.volume} BTC`;
  await chart.getByText(details, { exact: false }).waitFor();
  await chart.getByTestId('spot-market-analytics').getByText('Объём периода').waitFor();
  await chart.getByTestId('spot-market-analytics').getByText('0.003 BTC', { exact: true }).waitFor();
  await chart.getByTestId('spot-volume-bars').waitFor();
  await chart.getByTestId('spot-indicator-sma14').click();
  assert.equal(await chart.getByTestId('spot-indicator-sma14').getAttribute('aria-selected'), 'true');
  await chart.getByTestId('spot-selected-indicators').getByText('RSI 14').waitFor();
  await chart.screenshot({ path: screenshot.replace(/\.png$/, '-candles.png') });
  console.log('Verified sandbox candles:', JSON.stringify(hours));
  await chart.getByTestId('spot-candle-interval-5m').click();
  await chart.getByText('Последние 2 часа · UTC').waitFor();
  await chart.getByText('Открытие', { exact: false }).waitFor();
  assert.equal(await chart.getByTestId('spot-candle-interval-5m').getAttribute('aria-selected'), 'true');
  await chart.getByTestId('spot-candle-interval-1h').click();
  await chart.getByText(details, { exact: false }).waitFor();


  // A real second independent market, not a fabricated catalog entry.
  const catalog = await responseJson(await fetch(base + '/v1/exchange/markets'), 200);
  assert.deepEqual(catalog.items.map(m => m.symbol), ['BTCUSDT', 'ETHUSDT']);
  for (const [side, token, quantity] of [['SELL', seller.session.token, '0.2'], ['BUY', buyer.session.token, '0.1']]) {
    const command = await responseJson(await post('/v1/exchange/spot/orders', {
      clientRequestId: 'eth-' + side, symbol: 'ETHUSDT', side, type: 'LIMIT',
      limitPrice: '2100.01', quantity, timeInForce: 'GTC',
    }, token), 202);
    for (let i = 0; i < 50; i++) {
      const receipt = await responseJson(await fetch(base + '/v1/exchange/spot/commands/' + command.sequence,
        { headers: { authorization: 'Bearer ' + token } }), 200);
      if (receipt.state === 'PROCESSED') { assert.ok(receipt.result.orderId); break; }
      assert.ok(i < 49);
      await sleep(100);
    }
  }
  const ethTab = page.getByTestId('spot-pair-ETHUSDT');
  const btcTab = page.getByTestId('spot-pair-BTCUSDT');
  await ethTab.click();
  await chart.getByText('ETH/USDT · Часовые свечи').waitFor();
  await chart.getByText('Открытие 2100.01', { exact: false }).waitFor();
  await trades.getByText('0.1 ETH', { exact: true }).waitFor();
  await book.getByText('2100.01', { exact: true }).waitFor();
  assert.equal(await ethTab.getAttribute('aria-selected'), 'true');
  assert.equal(await chart.getByText(details, { exact: false }).count(), 0);
  assert.equal(await book.getByText('45000.01', { exact: true }).count(), 0);
  const form = page.getByTestId('sandbox-limit-form');
  await form.getByText('Количество, ETH', { exact: true }).waitFor();
  await form.getByLabel('Лимитная цена', { exact: true }).fill('2000');
  await form.getByLabel('Количество в заявке', { exact: true }).fill('0.02');
  await form.getByRole('button', { name: 'Отправить тестовую заявку' }).click();
  await form.getByText(/№ .*: Неисполненный остаток размещён в стакане/).waitFor();
  // Successful placement refreshes all public reads without switching the pair.
  await book.getByText('2000', { exact: true }).waitFor();
  await page.getByTestId('independent-spot-orders').getByText('ETHUSDT · Покупка', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Обновить рынок VeltriX' }).click();
  await book.getByText('2000', { exact: true }).waitFor();
  assert.equal(await ethTab.getAttribute('aria-selected'), 'true');
  await btcTab.click();
  await chart.getByText(details, { exact: false }).waitFor();
  assert.equal(await book.getByText('2100.01', { exact: true }).count(), 0);
  await ethTab.click();
  await book.getByText('2100.01', { exact: true }).waitFor();
  await page.screenshot({ path: screenshot.replace(/\.png$/, '-multi-market.png') });
  const desktop = await browser.newContext({ viewport: { width: 1440, height: 900 }, storageState: await context.storageState() });
  try {
    const wide = await desktop.newPage();
    wide.on('pageerror', (error) => errors.push(error.message));
    await wide.goto(base + '/trade');
    await wide.waitForFunction(() => {
      const chart = document.querySelector('[data-testid="spot-hour-candles"]')?.getBoundingClientRect();
      const ticket = document.querySelector('[data-testid="sandbox-limit-form"]')?.getBoundingClientRect();
      return chart && ticket && chart.right <= ticket.left && Math.abs(chart.top - ticket.top) <= 1;
    }, undefined, { timeout: 15_000 });
    await wide.screenshot({ path: screenshot.replace(/\.png$/, '-desktop.png') });
  } finally {
    await desktop.close();
  }

  // A transport failure on ETH never displays cached BTC data or silently switches markets.
  const ethBookUrl = base + '/v1/exchange/markets/ETHUSDT/book';
  await page.route(ethBookUrl, route => route.abort('connectionfailed'));
  await page.getByRole('button', { name: 'Обновить рынок VeltriX' }).click();
  await page.getByText('Не удалось получить стакан VeltriX.', { exact: true }).waitFor();
  assert.equal(await book.count(), 0);
  assert.equal(await ethTab.getAttribute('aria-selected'), 'true');
  await page.unroute(ethBookUrl);
  await page.getByRole('button', { name: 'Обновить рынок VeltriX' }).click();
  await book.getByText('2100.01', { exact: true }).waitFor();

  const availabilityUrl = base + '/v1/exchange/availability';
  // During maintenance, the UI keeps server-backed reads and hides placement.
  await page.route(availabilityUrl, (route) => route.fulfill({ status: 200,
    json: { ok: true, data: { version: 1, capabilities: { spot: { state: 'CLOSED', reason: 'MAINTENANCE' } } } } }));
  await page.getByRole('button', { name: 'Обновить рынок VeltriX' }).click();
  await page.getByText('Технические работы', { exact: true }).waitFor();
  await book.waitFor();
  await page.getByTestId('independent-spot-orders').waitFor();
  assert.equal(await form.count(), 0, 'Maintenance exposed placement');
  await page.getByRole('tab', { name: 'Активы' }).click();
  await page.getByRole('button', { name: 'Открыть тестовый спотовый счёт' }).click();
  await page.getByTestId('independent-spot-balances').waitFor();
  assert.equal(await form.count(), 0, 'Assets entry bypassed maintenance');
  await page.unroute(availabilityUrl);

  await page.route(availabilityUrl, (route) => route.fulfill({ status: 200,
    json: { ok: true, data: { version: 1, capabilities: { spot: { state: 'CLOSED', reason: 'ENGINE_NOT_ENABLED' } } } } }));
  requests.length = 0;
  await page.getByRole('button', { name: 'Обновить рынок VeltriX' }).click();
  await page.getByText('Закрыто', { exact: true }).waitFor();
  assert.equal(await book.count(), 0, 'Closed capability retained sandbox depth');
  // A private poll may have started immediately before the refresh click.
  // Once availability is requested, no new market/account read may start.
  const availabilityRequest = requests.findIndex(([method, path]) => method === 'GET' && path === '/v1/exchange/availability');
  assert.ok(availabilityRequest >= 0);
  assert.deepEqual(requests.slice(availabilityRequest), [['GET', '/v1/exchange/availability']]);
  assert.deepEqual(errors, []);
  console.log('PASS: independent Spot BTC/ETH selection, committed depth and deals, pair-specific form, refresh retention, outage recovery and CLOSED.');
} finally {
  await browser?.close();
  if (runner && runner.exitCode === null && runner.signalCode === null) {
    runner.kill();
    await once(runner, 'exit');
  }
  rmSync(dir, { recursive: true, force: true });
}
