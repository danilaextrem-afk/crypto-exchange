import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ManualClock } from '../src/common/clock.ts';
import { http, jsonPost, register, startStack } from './e2e-support.ts';

const instrument = { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', tickSize: '0.01', quantityStep: '0.001', minNotional: '1' };
const path = '/v1/exchange/spot/accounting-evidence';
const query = path + '?symbol=BTCUSDT';

test('sandbox accounting endpoint is caller-only, read-only, private and rate limited', async t => {
  const clock = new ManualClock();
  const stack = await startStack('ws://127.0.0.1:1', { MARKET_DATA_MODE: 'simulated' }, undefined, { clock, sandboxSpot: instrument });
  t.after(() => stack.app.stop());
  const alice = await register(stack);
  const bob = await register(stack);
  const charlie = await register(stack);
  assert.equal((await http(stack, query)).status, 401);
  for (const bad of [path, query + '&userId=other', query + '&symbol=ETHUSDT', query + '&before=2', path + '?symbol=btc']) {
    assert.equal((await http(stack, bad, { headers: alice.auth })).status, 400);
  }
  assert.equal((await http(stack, path + '?symbol=ETHUSDT', { headers: alice.auth })).status, 404);
  for (const [side, user] of [['SELL', bob], ['BUY', alice]] as const) {
    assert.equal((await http(stack, '/v1/exchange/spot/orders', jsonPost({
      symbol: instrument.symbol, side, type: 'LIMIT', quantity: '0.2', limitPrice: '100', timeInForce: 'GTC', clientRequestId: side,
    }, user.auth))).status, 202);
    clock.advance(100);
  }
  const read = (headers: Record<string, string>) => http(stack, query, { headers });
  const aliceReport = await read(alice.auth);
  assert.equal(aliceReport.status, 200);
  assert.equal(aliceReport.headers.get('cache-control'), 'no-store');
  assert.equal(aliceReport.body.data.kind, 'ready');
  assert.equal(aliceReport.body.data.evidence.closingQuantity, '1.1996');
  assert.equal(aliceReport.body.data.evidence.executions.items[0].side, 'BUY');
  const bobReport = await read(bob.auth);
  assert.equal(bobReport.body.data.evidence.closingQuantity, '0.8');
  assert.equal(bobReport.body.data.evidence.executions.items[0].side, 'SELL');
  assert.deepEqual((await read(charlie.auth)).body.data.evidence.executions.items, []);
  assert.equal((await http(stack, '/v1/me/settings', { ...jsonPost({ hideBalances: true }, alice.auth), method: 'PATCH' })).status, 200);
  assert.deepEqual((await read(alice.auth)).body.data, { kind: 'unavailable', reason: 'HIDDEN_BALANCES' });
  assert.equal((await read(alice.auth)).status, 200);
  assert.equal((await read(alice.auth)).status, 429);
  assert.equal((await read(bob.auth)).status, 200);
});

test('accounting endpoint is not mounted when the sandbox is absent', async t => {
  const stack = await startStack('ws://127.0.0.1:1', { MARKET_DATA_MODE: 'simulated' });
  t.after(() => stack.app.stop());
  const user = await register(stack);
  assert.equal((await http(stack, query, { headers: user.auth })).status, 404);
});
