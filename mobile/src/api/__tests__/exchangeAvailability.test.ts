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

test('sandbox Futures rules require explicit metadata and keep trading closed', async () => {
  const capabilities = { futures: { state: 'CLOSED', reason: 'ENGINE_NOT_ENABLED' } };
  const envelope = { version: 1, capabilities, futuresInstrumentsAvailable: true };
  assert.equal(parseExchangeAvailability(envelope)?.futures?.state, 'CLOSED');
  assert.equal(parseExchangeAvailability(envelope)?.futuresInstrumentsAvailable, true);
  assert.equal(parseExchangeAvailability({ ...envelope, futuresInstrumentsAvailable: 'true' })?.futuresInstrumentsAvailable, undefined);
  const instrument = { symbol: 'BTCUSDT-PERP', tickSize: '0.01', lotSize: '1', minPrice: '1',
    maxPrice: '1000', leverage: 5, feePercent: '0.05', quoteScale: 2 };
  const api = new VeltrixApi({
    baseUrl: 'http://127.0.0.1:8080', tokens: createMemoryTokenStore('fixture'),
    fetchImpl: async (url, init) => {
      assert.equal(String(url), 'http://127.0.0.1:8080/v1/exchange/futures/instruments');
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture');
      return Response.json({ ok: true, data: { version: 1, mode: 'SANDBOX', items: [instrument] } });
    },
  });
  const signal = new AbortController().signal;
  assert.deepEqual(await api.sandboxFuturesInstrument(signal), instrument);
  instrument.leverage = 21;
  await assert.rejects(api.sandboxFuturesInstrument(signal), (e) => e instanceof ApiError && e.code === 'BAD_RESPONSE');
});
