import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { getSpotAccess } from '../../exchange/spotAvailability';
import { ApiError, createMemoryTokenStore, parseExchangeAvailability, VeltrixApi } from '../client';

test('exchange availability accepts recognised entries and leaves malformed or absent ones unconfirmed', () => {
  const status = parseExchangeAvailability({
    version: 1,
    capabilities: {
      spot: { state: 'CLOSED', reason: 'ENGINE_NOT_ENABLED' },
      futures: { state: 'AVAILABLE', reason: null },
      deposits: { state: 'AVAILABLE' },
      withdrawals: { state: 'UNRECOGNISED', reason: null },
      transfers: { state: 'CLOSED', reason: '  ' },
    },
  });
  assert.deepEqual(status, {
    spot: { state: 'CLOSED', reason: 'ENGINE_NOT_ENABLED' },
    futures: { state: 'AVAILABLE', reason: null },
    funding: null,
    deposits: null,
    withdrawals: null,
    transfers: null,
  });
  assert.equal(parseExchangeAvailability({ version: 2, capabilities: {} }), null);
  assert.equal(parseExchangeAvailability({ version: 1, capabilities: [] }), null);
});

test('exchange availability uses the public VeltriX endpoint and rejects invalid responses', async () => {
  const calls: string[] = [];
  const api = new VeltrixApi({
    baseUrl: 'https://veltrix.example',
    tokens: createMemoryTokenStore('private-session'),
    fetchImpl: async (input, init) => {
      calls.push(String(input));
      assert.equal(init?.method, 'GET');
      assert.equal(new Headers(init?.headers).has('authorization'), false);
      return Response.json({ ok: true, data: { version: 2, capabilities: {} } });
    },
  });
  await assert.rejects(api.exchangeAvailability(), (error) => error instanceof ApiError && error.code === 'BAD_RESPONSE');
  assert.deepEqual(calls, ['https://veltrix.example/v1/exchange/availability']);
});

test('spot maintenance is distinct from full closure and from order placement', () => {
  const spot = (entry: unknown) =>
    parseExchangeAvailability({ version: 1, capabilities: { spot: entry } })?.spot ?? null;

  assert.equal(getSpotAccess(spot({ state: 'AVAILABLE', reason: null })), 'trading');
  assert.equal(getSpotAccess(spot({ state: 'CLOSED', reason: 'MAINTENANCE' })), 'maintenance');
  assert.equal(getSpotAccess(spot({ state: 'CLOSED', reason: 'ENGINE_NOT_ENABLED' })), 'closed');
  assert.equal(getSpotAccess(spot({ state: 'CLOSED', reason: 'UNKNOWN_REASON' })), 'closed');
  assert.equal(getSpotAccess(spot({ state: 'MAINTENANCE', reason: null })), 'closed');
  assert.equal(getSpotAccess(spot(undefined)), 'closed');
});
