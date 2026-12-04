import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { limitValues, spotLimitPreview, SPOT_ORDER_MODES, spotPlacementMessage } from '../spotLimit';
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
    limitPrice: '250', quantity: '1', timeInForce: 'GTC' }, new AbortController().signal), /sandbox/);
});

test('all four modes, including retried intents, reach only the local sandbox unchanged', async () => {
  const bodies: unknown[] = [];
  const api = new VeltrixApi({ baseUrl: 'http://127.0.0.1:8080', tokens: createMemoryTokenStore('test'),
    fetchImpl: async (input, init) => {
      assert.equal(new URL(String(input)).pathname, '/v1/exchange/spot/orders');
      assert.equal(init?.method, 'POST');
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ ok: true, data: { sequence: '1', state: 'PENDING', result: null } });
    } });
  for (const timeInForce of SPOT_ORDER_MODES) {
    const intent = { clientRequestId: 'intent-' + timeInForce, symbol: 'BTCUSDT', side: 'BUY' as const,
      limitPrice: '250', quantity: '1', timeInForce };
    await api.submitSandboxLimit(intent, new AbortController().signal);
    await api.submitSandboxLimit(intent, new AbortController().signal);
    assert.deepEqual(bodies.splice(0), [{ ...intent, type: 'LIMIT' }, { ...intent, type: 'LIMIT' }]);
  }
});

test('full-fill fee estimate uses server rates and correct received asset', () => {
  const market = { ...rules, makerFeePercent: '0.1', takerFeePercent: '0.2' };
  assert.deepEqual(spotLimitPreview(market, 'BUY', '250', '0.004'), {
    notional: '1', feeAsset: 'BTC', makerFee: '0.000004', takerFee: '0.000008',
  });
  assert.deepEqual(spotLimitPreview(market, 'SELL', '250', '0.004'), {
    notional: '1', feeAsset: 'USDT', makerFee: '0.001', takerFee: '0.002',
  });
  assert.equal(spotLimitPreview(rules, 'BUY', '250', '0.004')?.makerFee, undefined);
  assert.equal(spotLimitPreview(market, 'BUY', '250.01', '0.004'), null);
});

test('fee calculation floors at eight places without floating point or hardcoded rates', () => {
  const market = { ...rules, qtyStep: '0.00000001', minQty: '0.00000001', makerFeePercent: '0.135', takerFeePercent: '0' };
  assert.deepEqual(spotLimitPreview(market, 'BUY', '9007199254740993.05', '0.00001234'), {
    notional: '111148838803.503854237', feeAsset: 'BTC', makerFee: '0.00000001', takerFee: '0',
  });
  assert.match(spotPlacementMessage('FOK_UNFILLED'), /отменена/);
  assert.match(spotPlacementMessage('POST_ONLY_WOULD_TRADE'), /отменена/);
});
