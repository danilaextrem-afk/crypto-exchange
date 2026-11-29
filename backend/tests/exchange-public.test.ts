import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import { http, startStack, waitLive } from './e2e-support.ts';
import type { Stack } from './e2e-support.ts';

describe('independent exchange public HTTP contract', () => {
  let feed: FakeBybitServer;
  let stack: Stack;
  before(async () => {
    feed = new FakeBybitServer({ deltaIntervalMs: 100 });
    stack = await startStack(await feed.start());
    await waitLive(stack);
  });
  after(async () => {
    if (stack) await stack.app.stop();
    if (feed) await feed.stop();
  });
  it('publishes only the versioned closed capability states', async () => {
    const result = await http(stack, '/v1/exchange/availability');
    const closed = { state: 'CLOSED', reason: 'NOT_ACTIVATED' };
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { ok: true, data: { version: 1, capabilities: {
      spot: closed, futures: closed, funding: closed, deposits: closed, withdrawals: closed, transfers: closed,
    } } });
  });
  it('never exposes reference instruments as own markets or a fabricated book', async () => {
    const result = await http(stack, '/v1/exchange/markets');
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { ok: true, data: { version: 1, markets: [] } });
    assert.equal((await http(stack, '/v1/exchange/markets/BTCUSDT/book')).status, 404);
  });
  it('does not mount financial writes', async () => {
    const result = await http(stack, '/v1/exchange/spot/orders', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(result.status, 404);
  });
});
