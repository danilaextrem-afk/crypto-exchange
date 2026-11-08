/**
 * Phase 4: shared asset identifiers (pair ↔ CoinGecko id) and favourites on the server.
 * Real HTTP and SQLite; market data from the local Bybit imitation.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import type { Stack } from './e2e-support.ts';
import { http, json, jsonPost, register, startStack } from './e2e-support.ts';

let bybit: FakeBybitServer;
let stack: Stack;

before(async () => {
  bybit = new FakeBybitServer({ deltaIntervalMs: 200 });
  const feedUrl = await bybit.start();
  stack = await startStack(feedUrl, { MARKET_PAIRS: 'BTC/USDT,ETH/USDT,SOL/USDT' });
});

after(async () => {
  await stack.app.stop();
  await bybit.stop();
});

describe('Phase 4: shared asset identifiers', () => {
  it('every DEMO pair carries the CoinGecko id of its coin, so the app never links by ticker', async () => {
    const res = await http(stack, '/v1/config');
    assert.equal(res.status, 200);
    const pairs = res.body.data.pairs as Array<{ symbol: string; coinId: string | null }>;
    assert.deepEqual(
      pairs.map((p) => [p.symbol, p.coinId]),
      [
        ['BTCUSDT', 'bitcoin'],
        ['ETHUSDT', 'ethereum'],
        ['SOLUSDT', 'solana'],
      ],
    );
  });
});

describe('Phase 4: favourites (watchlist) on the server', () => {
  it('needs a session', async () => {
    assert.equal((await http(stack, '/v1/watchlist')).status, 401);
    assert.equal((await http(stack, '/v1/watchlist', jsonPost({ coinId: 'bitcoin' }))).status, 401);
  });

  it('adds in order, ignores repeats, removes, and removing a missing coin is not an error', async () => {
    const user = await register(stack);
    assert.deepEqual((await http(stack, '/v1/watchlist', { headers: user.auth })).body.data, { coinIds: [], max: 200 });
    await http(stack, '/v1/watchlist', jsonPost({ coinId: 'ethereum' }, user.auth));
    await http(stack, '/v1/watchlist', jsonPost({ coinId: 'bitcoin' }, user.auth));
    const again = await http(stack, '/v1/watchlist', jsonPost({ coinId: 'ethereum' }, user.auth));
    assert.equal(again.status, 200);
    assert.deepEqual(again.body.data.coinIds, ['ethereum', 'bitcoin']);
    const removed = await http(stack, '/v1/watchlist/ethereum', json('DELETE', {}, user.auth));
    assert.deepEqual(removed.body.data.coinIds, ['bitcoin']);
    const missing = await http(stack, '/v1/watchlist/ethereum', json('DELETE', {}, user.auth));
    assert.equal(missing.status, 200);
    assert.deepEqual(missing.body.data.coinIds, ['bitcoin']);
    const dotted = await http(stack, '/v1/watchlist', jsonPost({ coinId: 'usd-coin' }, user.auth));
    assert.deepEqual(dotted.body.data.coinIds, ['bitcoin', 'usd-coin']);
  });

  it('rejects ids that are not CoinGecko ids and unknown fields', async () => {
    const user = await register(stack);
    for (const coinId of ['Bitcoin', '', '../etc', 'a b', '<script>', 'x'.repeat(101)]) {
      const res = await http(stack, '/v1/watchlist', jsonPost({ coinId }, user.auth));
      assert.equal(res.status, 400, `coinId ${JSON.stringify(coinId)}`);
    }
    assert.equal((await http(stack, '/v1/watchlist', jsonPost({ coinId: 'bitcoin', extra: 1 }, user.auth))).status, 400);
    assert.equal((await http(stack, '/v1/watchlist/%E0%A4%A', json('DELETE', {}, user.auth))).status, 400);
  });

  it('imports a device list once: existing coins keep their place, new ones are appended, duplicates ignored', async () => {
    const user = await register(stack);
    await http(stack, '/v1/watchlist', jsonPost({ coinId: 'solana' }, user.auth));
    const res = await http(stack, '/v1/watchlist/import', jsonPost({ coinIds: ['bitcoin', 'solana', 'bitcoin', 'ripple'] }, user.auth));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data.coinIds, ['solana', 'bitcoin', 'ripple']);
    assert.equal(res.body.data.imported, 2);
    assert.equal(res.body.data.skipped, 0);
    const bad = await http(stack, '/v1/watchlist/import', jsonPost({ coinIds: ['bitcoin', 42] }, user.auth));
    assert.equal(bad.status, 400);
  });

  it('enforces the limit of 200 coins (adding and importing)', async () => {
    const user = await register(stack);
    const ids = Array.from({ length: 205 }, (_, i) => `coin-${i}`);
    const imported = await http(stack, '/v1/watchlist/import', jsonPost({ coinIds: ids }, user.auth));
    assert.equal(imported.body.data.coinIds.length, 200);
    assert.equal(imported.body.data.skipped, 5);
    const over = await http(stack, '/v1/watchlist', jsonPost({ coinId: 'bitcoin' }, user.auth));
    assert.equal(over.status, 409);
    assert.equal(over.body.error.code, 'LIMIT_REACHED');
  });

  it('is private to the account and is deleted with it', async () => {
    const a = await register(stack);
    const b = await register(stack);
    await http(stack, '/v1/watchlist', jsonPost({ coinId: 'bitcoin' }, a.auth));
    assert.deepEqual((await http(stack, '/v1/watchlist', { headers: b.auth })).body.data.coinIds, []);
    await http(stack, '/v1/watchlist/bitcoin', json('DELETE', {}, b.auth));
    assert.deepEqual((await http(stack, '/v1/watchlist', { headers: a.auth })).body.data.coinIds, ['bitcoin'], 'b can not remove a\'s coin');
    const deleted = await http(stack, '/v1/me/delete', jsonPost({ password: a.password }, a.auth));
    assert.equal(deleted.status, 200);
    const left = stack.app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM watchlist WHERE user_id = ?', a.userId);
    assert.equal(Number(left?.n), 0);
  });

  it('two devices of one account: changes from each are kept (per-coin operations)', async () => {
    const user = await register(stack);
    const phone = user.auth;
    const login = await http(stack, '/v1/auth/login', jsonPost({ email: user.email, password: user.password }));
    const tablet = { authorization: `Bearer ${login.body.data.session.token}` };
    await http(stack, '/v1/watchlist', jsonPost({ coinId: 'bitcoin' }, phone));
    await http(stack, '/v1/watchlist', jsonPost({ coinId: 'solana' }, tablet));
    await http(stack, '/v1/watchlist', jsonPost({ coinId: 'ethereum' }, phone));
    assert.deepEqual((await http(stack, '/v1/watchlist', { headers: tablet })).body.data.coinIds, ['bitcoin', 'solana', 'ethereum']);
  });
});
