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

test('opt-in server timer captures while app is closed, honors maintenance/hidden balances and restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'veltrix-portfolio-auto-'));
  const clock = new ManualClock(Date.parse('2026-12-01T10:00:00Z'));
  const start = () => startStack('ws://127.0.0.1:1', { DATABASE_PATH: join(dir, 'sandbox.db'), MARKET_DATA_MODE: 'simulated' }, undefined, { clock, sandboxSpot: btc });
  let stack = await start();
  t.after(async () => { await stack.app.stop(); rmSync(dir, { recursive: true, force: true }); });
  const alice = await register(stack);
  const bob = await register(stack);
  const read = async (auth: Record<string, string>) => (await http(stack, path, { headers: auth })).body.data;
  const patch = (auth: Record<string, string>, body: unknown) => http(stack, path + '/auto', { ...jsonPost(body, auth), method: 'PATCH' });
  assert.equal((await patch({}, { enabled: true })).status, 401);
  assert.equal((await read(alice.auth)).autoCapture, false);
  assert.equal((await patch(alice.auth, { enabled: 'true' })).status, 400);
  assert.equal((await patch(alice.auth, { enabled: true, userId: 'bob' })).status, 400);
  assert.equal((await patch(alice.auth, { enabled: true })).body.data.autoCapture, true);
  assert.equal((await read(bob.auth)).autoCapture, false);
  assert.equal((await patch(bob.auth, { enabled: true })).body.data.autoCapture, true);
  assert.equal((await http(stack, '/v1/me/settings', { ...jsonPost({ hideBalances: true }, bob.auth), method: 'PATCH' })).status, 200);
  stack.app.flags.set('maintenance', true, 'test');
  clock.advance(60_000);
  assert.deepEqual((await read(alice.auth)).items, []);
  assert.equal((await patch(alice.auth, { enabled: true })).status, 503);
  stack.app.flags.set('maintenance', false, 'test');
  clock.advance(60_000);
  const first = await read(alice.auth);
  assert.equal(first.items.length, 1);
  assert.equal(first.items[0].subtotal, '10000');
  assert.equal(first.items[0].unpriced, 1);
  assert.deepEqual((await read(bob.auth)).items, []);
  clock.advance(60_000);
  assert.deepEqual((await read(alice.auth)).items, first.items);
  await stack.app.stop();
  clock.advance(2 * DAY);
  stack = await start(); // immediately processes today's due work, never backfills yesterday
  const next = await read(alice.auth);
  assert.equal(next.autoCapture, true);
  assert.equal(next.items.length, 2);
  assert.equal(next.items[1].day, next.items[0].day + 2);
  assert.deepEqual((await read(bob.auth)).items, []);
  stack.app.flags.set('maintenance', true, 'test');
  assert.equal((await patch(alice.auth, { enabled: false })).body.data.autoCapture, false);
  assert.equal((await read(alice.auth)).items.length, 2);
  stack.app.flags.set('maintenance', false, 'test');
  assert.equal((await http(stack, '/v1/me/delete', jsonPost({ password: bob.password }, bob.auth))).status, 200);
  assert.equal(stack.app.db.get<{count:number}>('SELECT COUNT(*) AS count FROM exchange_spot_portfolio_auto')?.count, 0);
});

test('auto capture has a durable bounded batch, preserves manual day and skips suspended accounts', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  let now = 2000 * DAY + 1000;
  const spot = new SandboxSpot(db, btc, () => now);
  for (let i = 0; i < 20; i++) {
    const id = 'user-' + String(i).padStart(2, '0');
    db.run('INSERT INTO users (id,email,display_name,password_hash,created_at,updated_at,password_changed_at) VALUES (?,?,?,?,?,?,?)', id, id + '@example.com', 'T', 'x', 1, 1, 1);
    spot.fund(id);
    spot.setPortfolioAutoCapture(id, true);
  }
  const manuallySaved = spot.capturePortfolioSnapshot('user-00').items;
  db.run('UPDATE users SET suspended_at = ? WHERE id = ?', now, 'user-01');
  assert.equal(spot.processPortfolioAutoCaptureBatch(), 14);
  assert.equal(spot.processPortfolioAutoCaptureBatch(), 4);
  assert.equal(spot.processPortfolioAutoCaptureBatch(), 0);
  assert.deepEqual(spot.portfolioHistory('user-00').items, manuallySaved);
  assert.deepEqual(spot.portfolioHistory('user-01').items, []);
  const next = db.get<{next_due_at:number}>('SELECT next_due_at FROM exchange_spot_portfolio_auto WHERE user_id = ?', 'user-00')!.next_due_at;
  now += 1000;
  spot.setPortfolioAutoCapture('user-00', true);
  assert.equal(db.get<{next_due_at:number}>('SELECT next_due_at FROM exchange_spot_portfolio_auto WHERE user_id = ?', 'user-00')!.next_due_at, next);
  spot.setPortfolioAutoCapture('user-02', false);
  now = next;
  assert.equal(spot.processPortfolioAutoCaptureBatch(), 15); // 16 due, one suspended
  assert.equal(spot.processPortfolioAutoCaptureBatch(), 3);
  assert.equal(spot.portfolioHistory('user-02').items.length, 1);
  assert.equal(spot.portfolioHistory('user-00').items.length, 2);
});

test('failed auto capture defers one account without blocking others, then retries', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  let now = 3000 * DAY + 1;
  const spot = new SandboxSpot(db, btc, () => now);
  for (const id of ['a', 'b']) {
    db.run('INSERT INTO users (id,email,display_name,password_hash,created_at,updated_at,password_changed_at) VALUES (?,?,?,?,?,?,?)', id, id + '@example.com', 'T', 'x', 1, 1, 1);
    spot.fund(id);
    spot.setPortfolioAutoCapture(id, true);
  }
  db.exec("CREATE TRIGGER test_spot_capture_failure BEFORE INSERT ON exchange_spot_portfolio_snapshots WHEN NEW.user_id = 'a' BEGIN SELECT RAISE(ABORT, 'test'); END;");
  let failures = 0;
  assert.equal(spot.processPortfolioAutoCaptureBatch(() => failures++), 1);
  assert.equal(failures, 1);
  assert.deepEqual(spot.portfolioHistory('a').items, []);
  assert.equal(spot.portfolioHistory('b').items.length, 1);
  assert.equal(spot.processPortfolioAutoCaptureBatch(), 0);
  db.exec('DROP TRIGGER test_spot_capture_failure');
  now += 5 * 60_000;
  assert.equal(spot.processPortfolioAutoCaptureBatch(), 1);
  assert.equal(spot.portfolioHistory('a').items.length, 1);
});
