import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { ApiError, createMemoryTokenStore, VeltrixApi, WEB_COOKIE_SESSION } from '../client';
import { independentSpotSequence, parseIndependentSpotBalances, parseIndependentSpotOrders, parseIndependentSpotAccountView } from '../independentSpotAccount';

const exact = '9007199254740993';
const row = {
  id: exact, symbol: 'BTCUSDT', side: 'SELL', type: 'LIMIT', limitPrice: '9007199254740993.01',
  quantity: '0.00000001', filledQuantity: '0', remainingQuantity: '0.00000001', cancelledQuantity: '0',
  status: 'OPEN', timeInForce: 'GTC', createdAt: 0, updatedAt: 1796238244000,
};
const balance = { account: 'spot', asset: 'BTC', available: '9007199254740993.01', locked: '0' };
const success = (data: unknown) => Response.json({ ok: true, data });

test('private account parsers retain exact decimals and signed-64-bit cursors', () => {
  const page = parseIndependentSpotOrders({ items: [row], nextCursor: exact }, null, 1);
  assert.equal(page?.nextCursor, exact);
  assert.equal(page?.items[0]?.quantity, row.quantity);
  assert.equal(page?.items[0]?.limitPrice, row.limitPrice);
  assert.equal(page?.items[0]?.createdAt, 0);
  assert.deepEqual(parseIndependentSpotBalances({ balances: [balance], serverTime: 1796238244000 }),
    [{ asset: 'BTC', available: balance.available, locked: '0' }]);
  assert.equal(independentSpotSequence('9223372036854775807'), true);
  assert.equal(independentSpotSequence('9223372036854775808'), false);
  assert.equal(independentSpotSequence('01'), false);
});

test('wrong accounts and malformed or non-progressing pages fail closed', () => {
  assert.equal(parseIndependentSpotBalances({ balances: [{ ...balance, account: 'funding' }], serverTime: 1 }), null);
  assert.equal(parseIndependentSpotBalances({ balances: [balance, balance], serverTime: 1 }), null);
  assert.equal(parseIndependentSpotOrders({ items: [row], nextCursor: '3' }, null, 1), null);
  assert.equal(parseIndependentSpotOrders({ items: [row], nextCursor: null }, exact, 5), null);
  assert.equal(parseIndependentSpotOrders({ items: [row, row], nextCursor: null }, null, 5), null);
  assert.equal(parseIndependentSpotOrders({ items: [{ ...row, quantity: 0.00000001 }], nextCursor: null }, null, 5), null);
  assert.deepEqual(parseIndependentSpotOrders({ items: [], nextCursor: null }, exact, 5), { items: [], nextCursor: null });
});

test('authenticated sandbox reads use only independent routes and preserve opaque query cursor', async () => {
  const calls: string[] = [];
  const api = new VeltrixApi({
    baseUrl: 'https://veltrix.example',
    tokens: createMemoryTokenStore('signed-in-session'),
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      assert.equal(init?.method, 'GET');
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer signed-in-session');
      calls.push(url.pathname);
      if (url.pathname === '/v1/exchange/accounts') return success({ balances: [balance], serverTime: 1 });
      assert.equal(url.searchParams.get('before'), exact);
      assert.equal(url.searchParams.get('limit'), '5');
      return success({ items: [{ ...row, id: '9007199254740992' }], nextCursor: null });
    },
  });
  assert.equal((await api.independentSpotBalances())[0]?.available, balance.available);
  assert.equal((await api.independentSpotOrders(5, exact)).items[0]?.id, '9007199254740992');
  await assert.rejects(api.independentSpotOrders(5, '09'), (error) => error instanceof ApiError && error.code === 'BAD_RESPONSE');
  assert.deepEqual(calls, ['/v1/exchange/accounts', '/v1/exchange/spot/orders']);
});

test('late successful or unauthorized cookie-backed account reads cannot cross sessions', async () => {
  for (const lateStatus of [200, 401]) {
    let finish!: (response: Response) => void;
    let started!: () => void;
    const began = new Promise<void>((resolve) => { started = resolve; });
    const first = new Promise<Response>((resolve) => { finish = resolve; });
    let requests = 0;
    let expired = 0;
    const api = new VeltrixApi({
      baseUrl: 'https://veltrix.example',
      tokens: createMemoryTokenStore(WEB_COOKIE_SESSION),
      onSessionExpired: () => { expired += 1; },
      fetchImpl: async (input) => {
        if (String(input).endsWith('/auth/login')) return success({ session: { token: WEB_COOKIE_SESSION } });
        if (requests++ === 0) { started(); return first; }
        return success({ balances: [{ ...balance, available: '2' }], serverTime: 1 });
      },
    });
    const old = api.independentSpotBalances();
    await began;
    await api.login('next@example.test', 'test-session');
    finish(lateStatus === 200 ? success({ balances: [balance], serverTime: 1 })
      : Response.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Expired' } }, { status: 401 }));
    await assert.rejects(old, (error) => error instanceof ApiError && error.code === 'NETWORK');
    assert.equal(expired, 0);
    assert.equal((await api.independentSpotBalances())[0]?.available, '2');
  }
});

test('an aborted private request cannot clear a valid session on a late 401', async () => {
  let finish!: (response: Response) => void;
  let started!: () => void;
  const began = new Promise<void>((resolve) => { started = resolve; });
  const result = new Promise<Response>((resolve) => { finish = resolve; });
  const api = new VeltrixApi({
    baseUrl: 'https://veltrix.example',
    tokens: createMemoryTokenStore(WEB_COOKIE_SESSION),
    fetchImpl: () => { started(); return result; },
  });
  const controller = new AbortController();
  const request = api.independentSpotBalances(controller.signal);
  await began;
  controller.abort();
  finish(Response.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Expired' } }, { status: 401 }));
  await assert.rejects(request, (error) => error instanceof ApiError && error.code === 'NETWORK');
  assert.equal(await api.hasSession(), true);
});

test('combined private snapshot validates both sections and discards responses across cookie sessions', async () => {
  const view = { balances: [balance], serverTime: 1, orders: { items: [row], nextCursor: null } };
  assert.equal(parseIndependentSpotAccountView(view, 5)?.orders.items[0]?.id, exact);
  assert.equal(parseIndependentSpotAccountView({ ...view, orders: { items: [row, row], nextCursor: null } }, 5), null);
  assert.equal(parseIndependentSpotAccountView({ ...view, balances: [] , serverTime: -1 }, 5), null);
  let start!: () => void;
  let finish!: (response: Response) => void;
  const began = new Promise<void>(resolve => { start = resolve; });
  const first = new Promise<Response>(resolve => { finish = resolve; });
  let reads = 0;
  const api = new VeltrixApi({
    baseUrl: 'https://veltrix.example', tokens: createMemoryTokenStore(WEB_COOKIE_SESSION),
    fetchImpl: async (input) => {
      if (String(input).endsWith('/auth/login')) return success({ session: { token: WEB_COOKIE_SESSION } });
      assert.equal(new URL(String(input)).pathname, '/v1/exchange/spot/account-view');
      assert.equal(new URL(String(input)).searchParams.get('limit'), '5');
      if (reads++ === 0) { start(); return first; }
      return success({ ...view, balances: [{ ...balance, available: '2' }], orders: { items: [], nextCursor: null } });
    },
  });
  const old = api.independentSpotAccountView(5);
  await began;
  await api.login('next@example.test', 'test-session');
  finish(success(view));
  await assert.rejects(old, (error) => error instanceof ApiError && error.code === 'NETWORK');
  assert.equal((await api.independentSpotAccountView(5)).balances[0]?.available, '2');
  assert.deepEqual((await api.independentSpotAccountView(5)).orders.items, []);
});
