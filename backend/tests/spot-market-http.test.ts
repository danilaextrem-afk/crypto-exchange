import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config/config.ts';
import { SpotCommandQueue } from '../src/exchange/spot-command-queue.ts';
import { SpotLedger } from '../src/exchange/spot-ledger.ts';
import { SpotSettlement } from '../src/exchange/spot-settlement.ts';
import { http, jsonPost, startStack, TEST_ENV } from './e2e-support.ts';

const instrument = { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', tickSize: '0.01', quantityStep: '0.001', minNotional: '1' };
const marketsPath = '/v1/exchange/markets';
const bookPath = marketsPath + '/BTCUSDT/book';

test('sandbox market reads only committed own orders, including after restarting the HTTP server', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'veltrix-spot-http-'));
  const env = { DATABASE_PATH: join(directory, 'sandbox.sqlite'), MARKET_DATA_MODE: 'simulated' };
  const start = () => startStack('ws://127.0.0.1:1', env, undefined, { sandboxSpot: instrument });
  let stack = await start();
  t.after(async () => {
    await stack.app.stop();
    rmSync(directory, { recursive: true, force: true });
  });

  const catalog = await http(stack, marketsPath);
  assert.equal(catalog.status, 200);
  assert.deepEqual(catalog.body, { ok: true, data: { items: [
    { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', tickSize: '0.01', qtyStep: '0.001', minQty: '0.001', minNotional: '1', state: 'AVAILABLE' },
  ] } });
  const empty = await http(stack, bookPath);
  assert.equal(empty.status, 200);
  assert.equal(empty.headers.get('cache-control'), 'no-store');
  assert.ok(Number.isSafeInteger(empty.body.data.serverTime) && empty.body.data.serverTime >= 0);
  assert.deepEqual(empty.body, { ok: true, data: {
    symbol: 'BTCUSDT', sequence: '0', bids: [], asks: [], serverTime: empty.body.data.serverTime,
  } });
  const unknown = await http(stack, marketsPath + '/ETHUSDT/book');
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.error.code, 'UNKNOWN_SYMBOL');
  const availability = await http(stack, '/v1/exchange/availability');
  assert.deepEqual(availability.body.data.capabilities.spot, { state: 'CLOSED', reason: 'ENGINE_NOT_ENABLED' });
  assert.equal((await http(stack, '/v1/exchange/spot/orders', jsonPost({}))).status, 404);

  const db = stack.app.db;
  const ledger = new SpotLedger(db);
  const queue = new SpotCommandQueue(db);
  const worker = new SpotSettlement(db, instrument);
  ledger.issueSandbox('fixture:BTC', 'maker', 'BTC', '2');
  const pending = queue.enqueue('maker', 'offer', {
    kind: 'place', side: 'SELL', symbol: 'BTCUSDT', limitPrice: '10', quantity: '2', tif: 'GTC',
  });
  assert.equal((await http(stack, bookPath)).body.data.sequence, '0');
  assert.equal(worker.processNext(), pending.sequence);

  await stack.app.stop();
  stack = await start();
  const restored = await http(stack, bookPath);
  assert.equal(restored.status, 200);
  assert.deepEqual(restored.body, { ok: true, data: {
    symbol: 'BTCUSDT', sequence: '1', bids: [], asks: [{ price: '10', quantity: '2' }], serverTime: restored.body.data.serverTime,
  } });
});

test('spot sandbox rejects a nonlocal server, live data mode, and LIVE trading', () => {
  const local = loadConfig({ ...TEST_ENV, MARKET_DATA_MODE: 'simulated' });
  assert.throws(() => createApp({ ...local, nodeEnv: 'production' }, { sandboxSpot: instrument }),
    /requires a local simulated backend with LIVE disabled/);
  for (const env of [{ HOST: '0.0.0.0' }, { MARKET_DATA_MODE: 'live' }, { LIVE_TRADING_ENABLED: 'true' }]) {
    const config = loadConfig({ ...TEST_ENV, MARKET_DATA_MODE: 'simulated', ...env });
    assert.throws(() => createApp(config, { sandboxSpot: instrument }), /requires a local simulated backend with LIVE disabled/);
  }
});
