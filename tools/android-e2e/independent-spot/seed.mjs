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
async function place(token, id, price) {
  const accepted = await post(ordersPath, {
    clientRequestId: id, symbol: 'BTCUSDT', type: 'LIMIT', side: 'SELL',
    limitPrice: price, quantity: '0.012', timeInForce: 'GTC',
  }, token, 202);
  for (let attempt = 0; attempt < 30; attempt++) {
    const receipt = await responseJson(await fetch(base + '/v1/exchange/spot/commands/' + accepted.sequence,
      { headers: { authorization: `Bearer ${token}` } }), 200);
    if (receipt.state === 'PROCESSED') {
      assert.ok(receipt.result.orderId);
      return String(receipt.result.orderId);
    }
    await sleep(100);
  }
  assert.fail('Sandbox command did not commit');
}

for (const [name, price] of [['alice', '45000.06'], ['bob', '49000.01']]) {
  const token = await register(name + '@example.com');
  await place(token, 'native-spot-' + name, price);
}
