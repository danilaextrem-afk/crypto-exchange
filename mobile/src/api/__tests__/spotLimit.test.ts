import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { limitValues } from '../spotLimit';
import { createMemoryTokenStore, VeltrixApi } from '../client';

const rules = { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', tickSize: '0.05', qtyStep: '0.002', minQty: '0.004', minNotional: '1' };
test('independent limit input uses exact arbitrary ticks, quantity steps and minimum notional', () => {
  assert.deepEqual(limitValues(rules, '9007199254740993,05', '0,0040'), { limitPrice: '9007199254740993.05', quantity: '0.004' });
  for (const [price, quantity] of [['250.01','0.004'], ['250','0.005'], ['1','0.004'], ['1000','0.002'], ['1e3','2'], ['500','-2']]) {
    assert.ok(limitValues(rules, price!, quantity!).error);
  }
});
test('sandbox write refuses a remote base before making a request', async () => {
  const api = new VeltrixApi({ baseUrl: 'https://example.com', tokens: createMemoryTokenStore('test'),
    fetchImpl: async () => assert.fail('unexpected remote request') });
  await assert.rejects(api.submitSandboxLimit({ clientRequestId: 'test-12345', symbol: 'BTCUSDT', side: 'BUY',
    limitPrice: '250', quantity: '1' }, new AbortController().signal), /sandbox/);
});
