import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ManualClock } from '../src/common/clock.ts';
import { openDatabase } from '../src/db/database.ts';
import { SandboxSpot } from '../src/exchange/sandbox-spot.ts';
import { http, jsonPost, register, startStack } from './e2e-support.ts';

const btc = { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', tickSize: '0.01', quantityStep: '0.001', minNotional: '1' };
const path = '/v1/exchange/spot/portfolio-history';
const DAY = 86_400_000;

test('portfolio history captures actual settled values, replaces same day, isolates users and survives restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'veltrix-portfolio-history-'));
  const clock = new ManualClock(Date.parse('2026-12-03T23:59:58Z'));
  const start = () => startStack('ws://127.0.0.1:1', { DATABASE_PATH: join(dir, 'sandbox.db'), MARKET_DATA_MODE: 'simulated' }, undefined, { clock, sandboxSpot: btc });
  let stack = await start();
  t.after(async () => { await stack.app.stop(); rmSync(dir, { recursive: true, force: true }); });
  assert.equal((await http(stack, path)).status, 401);
  assert.equal((await http(stack, path, jsonPost({}))).status, 401);
  const alice = await register(stack);
  const bob = await register(stack);
  const read = async (auth: Record<string, string>) => {
    const response = await http(stack, path, { headers: auth });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return response.body.data;
  };
  const capture = async (auth: Record<string, string>) => {
    const response = await http(stack, path, jsonPost({}, auth));
    assert.equal(response.status, 200);
    return response.body.data;
  };
  assert.deepEqual((await read(alice.auth)).items, []);
  await http(stack, '/v1/exchange/spot/account-view', { headers: alice.auth });
  assert.deepEqual((await read(alice.auth)).items, []); // GET never records
  const first = await capture(alice.auth);
  assert.deepEqual(first.items.map((row: {subtotal:string;unpriced:number}) => [row.subtotal, row.unpriced]), [['10000', 1]]);
  for (const [side, user] of [['SELL', bob], ['BUY', alice]] as const) {
    const response = await http(stack, '/v1/exchange/spot/orders', jsonPost({
      symbol: btc.symbol, side, type: 'LIMIT', quantity: '0.2', limitPrice: '100', timeInForce: 'GTC', clientRequestId: side,
    }, user.auth));
    assert.equal(response.status, 202);
    clock.advance(100);
  }
  const updated = await capture(alice.auth);
  assert.equal(updated.items.length, 1);
  assert.equal(updated.items[0].subtotal, '10099.96');
  assert.equal(updated.items[0].unpriced, 0);
  assert.ok(updated.items[0].capturedAt > first.items[0].capturedAt);
  assert.deepEqual((await read(bob.auth)).items, []);
  clock.advance(2000);
  const next = await capture(alice.auth);
  assert.equal(next.items.length, 2);
  assert.equal(next.items[1].day, next.items[0].day + 1);
  assert.equal((await http(stack, path, jsonPost({}, alice.auth))).status, 429);
  const captureBob = await http(stack, path, jsonPost({ subtotal: '999999', userId: 'alice' }, bob.auth));
  assert.equal(captureBob.status, 400);
  assert.deepEqual((await read(bob.auth)).items, []);
  await stack.app.stop();
  stack = await start();
  assert.deepEqual((await read(alice.auth)).items, next.items);
  assert.equal((await http(stack, '/v1/me/delete', jsonPost({ password: alice.password }, alice.auth))).status, 200);
  assert.equal(stack.app.db.get<{count:number}>('SELECT COUNT(*) AS count FROM exchange_spot_portfolio_snapshots')?.count, 0);
});

test('snapshot rows are capped at 90 days; future captures never overwrite newer facts and scopes do not mix', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  db.run("INSERT INTO users (id, email, display_name, password_hash, created_at, updated_at, password_changed_at) VALUES ('alice','a@example.com','A','x',1,1,1)");
  let now = 1000 * DAY;
  const spot = new SandboxSpot(db, btc, () => now);
  spot.fund('alice');
  for (let i = 0; i < 95; i++) { now += DAY; spot.capturePortfolioSnapshot('alice'); }
  assert.equal(db.get<{count:number}>('SELECT COUNT(*) AS count FROM exchange_spot_portfolio_snapshots')?.count, 90);
  const recent = spot.capturePortfolioSnapshot('alice');
  assert.equal(recent.items.length, 90);
  assert.equal(recent.items[0]?.day, Math.floor(now / DAY) - 89);
  now += 500;
  const later = spot.capturePortfolioSnapshot('alice').items.at(-1)!;
  now -= 100;
  assert.equal(spot.capturePortfolioSnapshot('alice').items.length, 89);
  now += 100;
  assert.deepEqual(spot.portfolioHistory('alice').items.at(-1), later);
  const changed = new SandboxSpot(db, [btc, { ...btc, symbol: 'ETHUSDT', base: 'ETH' }], () => now);
  assert.deepEqual(changed.portfolioHistory('alice').items, []);
});
