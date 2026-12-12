import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { spotFifoCostBasis } from '../spotFifoCostBasis.ts';
import type { SpotFifoInput } from '../spotFifoCostBasis.ts';
import type { IndependentSpotExecution } from '../independentSpotAccount.ts';

const NOW = 1700000000000;
const market = { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT' };
function trade(id: string, options: Partial<IndependentSpotExecution> = {}): IndependentSpotExecution {
  return { id, orderId: id, symbol: market.symbol, side: 'BUY', role: 'maker', quantity: '1', price: '10', fee: '0', feeAsset: 'BTC', executedAt: NOW, ...options };
}
function input(options: Partial<SpotFifoInput> = {}): SpotFifoInput {
  return { market, verifiedCompleteHistory: true, openingLots: [], executions: { items: [], nextCursor: null },
    closingQuantity: '0', serverTime: NOW, mark: null, ...options };
}
function ready(options: Partial<SpotFifoInput>) {
  const result = spotFifoCostBasis(input(options));
  assert.equal(result.kind, 'ready');
  if (result.kind !== 'ready') throw Error(result.reason);
  return result;
}

test('buy base fee reduces acquired inventory and sell quote fee reduces realized proceeds', () => {
  const result = ready({ executions: { items: [
    trade('2', { side: 'SELL', quantity: '0.45', price: '20', fee: '0.1', feeAsset: 'USDT' }),
    trade('1', { fee: '0.1' }),
  ], nextCursor: null }, closingQuantity: '0.45', mark: { symbol: market.symbol, price: '20', executedAt: NOW } });
  assert.equal(result.realized, '3.9');
  assert.equal(result.remainingKnownCost, '5');
  assert.equal(result.knownRemainingQuantity, '0.45');
  assert.equal(result.unrealized, '4');
  assert.equal(result.allocatedWithRounding, false);
});

test('oldest lot is sold first and profit reflects its own cost', () => {
  const result = ready({ openingLots: [{ quantity: '1', quoteCost: '10' }, { quantity: '2', quoteCost: '40' }],
    executions: { items: [trade('1', { side: 'SELL', quantity: '2', price: '30', feeAsset: 'USDT' })], nextCursor: null },
    closingQuantity: '1', mark: { symbol: market.symbol, price: '30', executedAt: NOW } });
  assert.equal(result.realized, '30');
  assert.equal(result.remainingKnownCost, '20');
  assert.equal(result.unrealized, '10');
});

test('unknown opening basis is not zero; only known sale portion is reported', () => {
  const result = ready({ openingLots: [{ quantity: '1', quoteCost: null }],
    executions: { items: [
      trade('2', { side: 'SELL', quantity: '1.5', price: '20', feeAsset: 'USDT' }),
      trade('1'),
    ], nextCursor: null }, closingQuantity: '0.5', mark: { symbol: market.symbol, price: '20', executedAt: NOW } });
  assert.equal(result.realized, null);
  assert.equal(result.knownRealized, '5');
  assert.equal(result.unknownSoldQuantity, '1');
  assert.equal(result.unknownRemainingQuantity, '0');
  assert.equal(result.unrealized, '5');
});

test('unknown cost of remaining assets suppresses total unrealized profit', () => {
  const result = ready({ openingLots: [{ quantity: '2', quoteCost: null }, { quantity: '1', quoteCost: '10' }],
    closingQuantity: '3', mark: { symbol: market.symbol, price: '30', executedAt: NOW } });
  assert.equal(result.realized, '0');
  assert.equal(result.knownRealized, null);
  assert.equal(result.unknownRemainingQuantity, '2');
  assert.equal(result.remainingKnownCost, '10');
  assert.equal(result.unrealized, null);
});

test('repeating cost division conserves the full cost across subsequent sales', () => {
  const openingLots = [{ quantity: '3', quoteCost: '1' }];
  const sales = ['3', '2', '1'].map(id => trade(id, { side: 'SELL', price: '1', feeAsset: 'USDT' }));
  const partial = ready({ openingLots, executions: { items: sales.slice(1), nextCursor: null }, closingQuantity: '1' });
  assert.equal(partial.realized, '1.333333333334');
  assert.equal(partial.remainingKnownCost, '0.333333333334');
  assert.equal(partial.allocatedWithRounding, true);
  const full = ready({ openingLots, executions: { items: sales, nextCursor: null }, closingQuantity: '0' });
  assert.equal(full.realized, '2');
  assert.equal(full.remainingKnownCost, '0');
  assert.equal(full.unrealized, '0');
});

test('missing, stale, future or other-market mark never produces unrealized P&L', () => {
  for (const mark of [null, { symbol: market.symbol, price: '20', executedAt: NOW - 86400001 },
    { symbol: market.symbol, price: '20', executedAt: NOW + 1 }, { symbol: 'ETHUSDT', price: '20', executedAt: NOW },
    { symbol: market.symbol, price: '0', executedAt: NOW }]) {
    const result = ready({ openingLots: [{ quantity: '1', quoteCost: '10' }], closingQuantity: '1', mark });
    assert.equal(result.unrealized, null);
    assert.equal(result.markTime, null);
  }
  assert.equal(ready({ openingLots: [{ quantity: '1', quoteCost: '10' }], closingQuantity: '1',
    mark: { symbol: market.symbol, price: '5', executedAt: NOW - 86400000 } }).unrealized, '-5');
});

test('unverified history, truncation, duplicated or out-of-order fills and future timestamps are rejected', () => {
  for (const [options, reason] of [
    [{ verifiedCompleteHistory: false }, 'UNVERIFIED_HISTORY'],
    [{ executions: { items: [], nextCursor: '1' } }, 'UNVERIFIED_HISTORY'],
    [{ executions: { items: [trade('1'), trade('1')], nextCursor: null } }, 'INVALID_INPUT'],
    [{ executions: { items: [trade('1'), trade('2')], nextCursor: null } }, 'INVALID_INPUT'],
    [{ executions: { items: [trade('1', { executedAt: NOW + 1 })], nextCursor: null } }, 'INVALID_INPUT'],
    [{ executions: { items: [trade('1', { symbol: 'ETHUSDT' })], nextCursor: null } }, 'INVALID_INPUT'],
  ] as Array<[Partial<SpotFifoInput>, string]>) assert.deepEqual(spotFifoCostBasis(input(options)), { kind: 'unavailable', reason });
});

test('fails closed for oversold inventory, balance mismatch and invalid fee records', () => {
  for (const [options, reason] of [
    [{ executions: { items: [trade('1', { side: 'SELL', feeAsset: 'USDT' })], nextCursor: null } }, 'INSUFFICIENT_INVENTORY'],
    [{ openingLots: [{ quantity: '1', quoteCost: null }], closingQuantity: '2' }, 'BALANCE_MISMATCH'],
    [{ executions: { items: [trade('1', { fee: '0.1', feeAsset: 'USDT' })], nextCursor: null } }, 'UNSUPPORTED_FEE'],
    [{ executions: { items: [trade('1', { fee: '1' })], nextCursor: null } }, 'UNSUPPORTED_FEE'],
    [{ openingLots: [{ quantity: '0', quoteCost: '0' }] }, 'INVALID_INPUT'],
  ] as Array<[Partial<SpotFifoInput>, string]>) assert.deepEqual(spotFifoCostBasis(input(options)), { kind: 'unavailable', reason });
});

test('very large holdings preserve tiny signed values without floating-point arithmetic', () => {
  const result = ready({ openingLots: [{ quantity: '9007199254740993.0000000000001', quoteCost: '9007199254740993.0000000000002' }],
    closingQuantity: '9007199254740993.0000000000001', mark: { symbol: market.symbol, price: '1', executedAt: NOW } });
  assert.equal(result.unrealized, '-0.0000000000001');
  assert.equal(result.allocatedWithRounding, false);
});

test('mark changes never alter realized cost allocation precision or known remaining basis', () => {
  const options: Partial<SpotFifoInput> = { openingLots: [{ quantity: '3', quoteCost: '1' }],
    executions: { items: [trade('1', { side: 'SELL', price: '1', feeAsset: 'USDT' })], nextCursor: null },
    closingQuantity: '2' };
  const noMark = ready(options);
  const marked = ready({ ...options, mark: { symbol: market.symbol, price: '1.00000000000000000001', executedAt: NOW } });
  assert.equal(marked.quoteScale, noMark.quoteScale);
  assert.equal(marked.realized, noMark.realized);
  assert.equal(marked.remainingKnownCost, noMark.remainingKnownCost);
  assert.equal(marked.unrealized, '1.33333333333300000002');
});
