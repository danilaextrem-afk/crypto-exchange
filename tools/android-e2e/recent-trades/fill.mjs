// Seeds only the disposable #38 fake runner on loopback.
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
const base = 'http://127.0.0.1:8080';
async function responseJson(response, status) {
  assert.equal(response.status, status);
  const payload = await response.json();
  assert.equal(payload.ok, true);
  return payload.data;
}

const ordersPath = '/v1/exchange/spot/orders';
const pass = 'sandbox-test-pass-2026';
async function post(path, body, token, status) {
  return responseJson(await fetch(base + path, { method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  }), status);
}
async function register(email) {
  return (await post('/v1/auth/register', { email, password: pass }, undefined, 201)).session.token;
}
const path = '/v1/exchange/markets/BTCUSDT/trades?limit=5';
const tape = async () => (await responseJson(await fetch(base + path), 200)).items;
assert.deepEqual(await tape(), []);
const buyer = await register('tape-buyer@example.com');
await post(ordersPath, {
  clientRequestId: 'native-tape-buy', symbol: 'BTCUSDT', type: 'LIMIT', side: 'BUY',
  limitPrice: '45000.06', quantity: '0.001', timeInForce: 'GTC',
}, buyer, 202);
for (let attempt = 0; attempt < 50; attempt++) {
  const fills = await tape();
  if (fills.length) {
    assert.equal(fills.length, 1);
    const [fill] = fills;
    assert.deepEqual([fill.symbol, fill.takerSide, fill.price, fill.quantity], ['BTCUSDT','BUY','45000.06','0.001']);
    console.log('Committed sandbox fill', JSON.stringify(fill));
    break;
  }
  if (attempt === 49) assert.fail('No committed fill');
  await sleep(100);
}
