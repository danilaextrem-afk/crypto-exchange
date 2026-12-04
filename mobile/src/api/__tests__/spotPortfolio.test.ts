import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { spotAssetAllocation, spotExecutionFees, spotExecutionNotional } from '../spotPortfolio';
import { parseIndependentSpotExecutions } from '../independentSpotAccount';
import { ApiError, VeltrixApi, createMemoryTokenStore, WEB_COOKIE_SESSION } from '../client';

const row = { id: '9007199254740993', orderId: '9007199254740999', symbol: 'BTCUSDT',
  side: 'BUY' as const, role: 'taker' as const, price: '100.01', quantity: '0.2', fee: '0.0004',
  feeAsset: 'BTC', executedAt: 1796238244000 };
const success = (data: unknown) => Response.json({ ok: true, data });

test('allocation combines only the same asset using exact decimal amounts', () => {
  assert.deepEqual(spotAssetAllocation({ asset: 'BTC', available: '0.1', locked: '0.2' }), { total: '0.3', lockedPercent: 66.66 });
  assert.deepEqual(spotAssetAllocation({ asset: 'BTC', available: '0', locked: '0' }), { total: '0', lockedPercent: 0 });
  assert.equal(spotAssetAllocation({ asset: 'BTC', available: '9007199254740993.00000001', locked: '0.00000002' }).total, '9007199254740993.00000003');
});
test('execution notional and page fees use exact arithmetic without mixing currencies', () => {
  assert.equal(spotExecutionNotional(row), '20.002');
  assert.equal(spotExecutionNotional({ ...row, price: '9007199254740993.01', quantity: '0.00000001' }), '90071992.5474099301');
  assert.deepEqual(spotExecutionFees([row, { ...row, id: '2', fee: '0.00000001' }, { ...row, id: '1', feeAsset: 'USDT', fee: '5' }]),
    [{ asset: 'BTC', amount: '0.00040001' }, { asset: 'USDT', amount: '5' }]);
});
test('execution pages validate exact descending trade IDs and reject malformed rows or cursors', () => {
  const data = { items: [row], nextCursor: row.id };
  assert.deepEqual(parseIndependentSpotExecutions(data, null, 1), data);
  assert.equal(parseIndependentSpotExecutions(data, row.id, 1), null);
  assert.equal(parseIndependentSpotExecutions({ ...data, nextCursor: row.orderId }, null, 1), null);
  assert.equal(parseIndependentSpotExecutions({ ...data, items: [row, row], nextCursor: null }, null, 2), null);
  for (const bad of [{ fee: '-1' }, { price: '0' }, { quantity: 1 }, { role: 'other' }, { feeAsset: '?amp' }, { orderId: '0' }]) {
    assert.equal(parseIndependentSpotExecutions({ items: [{ ...row, ...bad }], nextCursor: null }, null, 1), null);
  }
});
test('private executions use authenticated own-market endpoint and opaque cursor', async () => {
  let calls = 0;
  const api = new VeltrixApi({ baseUrl: 'https://veltrix.example', tokens: createMemoryTokenStore('private'),
    fetchImpl: async (input, init) => {
      calls++;
      const url = new URL(String(input));
      assert.equal(url.pathname, '/v1/exchange/spot/executions');
      assert.equal(url.searchParams.get('before'), '9007199254740994');
      assert.equal(url.searchParams.get('limit'), '10');
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer private');
      return success({ items: [row], nextCursor: null });
    } });
  assert.equal((await api.independentSpotExecutions(10, '9007199254740994')).items[0]?.id, row.id);
  await assert.rejects(api.independentSpotExecutions(10, '01'), (e) => e instanceof ApiError && e.code === 'BAD_RESPONSE');
  assert.equal(calls, 1);
});
test('late execution response cannot cross cookie sessions', async () => {
  let start!: () => void;
  let finish!: (response: Response) => void;
  const began = new Promise<void>(resolve => { start = resolve; });
  const result = new Promise<Response>(resolve => { finish = resolve; });
  const api = new VeltrixApi({ baseUrl: 'https://veltrix.example', tokens: createMemoryTokenStore(WEB_COOKIE_SESSION),
    fetchImpl: async input => {
      if (String(input).endsWith('/auth/login')) return success({ session: { token: WEB_COOKIE_SESSION } });
      start(); return result;
    } });
  const old = api.independentSpotExecutions(10);
  await began;
  await api.login('next@example.test', 'test-session');
  finish(success({ items: [row], nextCursor: null }));
  await assert.rejects(old, (e) => e instanceof ApiError && e.code === 'NETWORK');
});
