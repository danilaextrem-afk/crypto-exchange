import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { IndependentSpotExecution, IndependentSpotExecutionPage } from '../independentSpotAccount.ts';
import { spotSettlementFlows } from '../spotSettlementFlows.ts';

const markets = [
  { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT' },
  { symbol: 'ETHUSDT', base: 'ETH', quote: 'USDT' },
];
function fill(id: string, data: Partial<IndependentSpotExecution> = {}): IndependentSpotExecution {
  return { id, orderId: id, symbol: 'BTCUSDT', side: 'BUY', role: 'taker', price: '10', quantity: '0.2', fee: '0.0004', feeAsset: 'BTC', executedAt: 1700000000000, ...data };
}
function report(items: IndependentSpotExecution[], nextCursor: string | null = null) {
  const page: IndependentSpotExecutionPage = { items, nextCursor };
  return spotSettlementFlows(page, markets);
}

test('buy settlement matches documented net base credit and gross quote debit', () => {
  assert.deepEqual(report([fill('1')]), { included: 1, excluded: 0, hasEarlier: false, unsupportedSymbols: [], assets: [
    { asset: 'BTC', incoming: '0.2', outgoing: '0', fees: '0.0004', net: '+0.1996' },
    { asset: 'USDT', incoming: '0', outgoing: '2', fees: '0', net: '-2' },
  ] });
});

test('sell settlement deducts quote fee without double counting gross outflow', () => {
  const result = report([fill('2', { side: 'SELL', role: 'maker', fee: '0.002', feeAsset: 'USDT' })]);
  assert.deepEqual(result.assets, [
    { asset: 'BTC', incoming: '0', outgoing: '0.2', fees: '0', net: '-0.2' },
    { asset: 'USDT', incoming: '2', outgoing: '0', fees: '0.002', net: '+1.998' },
  ]);
});

test('shared quote totals aggregate across pairs but do not sum different currencies', () => {
  const result = report([
    fill('3', { symbol: 'ETHUSDT', side: 'SELL', quantity: '2', price: '5', fee: '0.02', feeAsset: 'USDT' }),
    fill('2', { quantity: '0.1', fee: '0.0002' }),
    fill('1', { side: 'SELL', quantity: '0.05', price: '12', fee: '0.0006', feeAsset: 'USDT' }),
  ]);
  assert.equal(result.included, 3);
  assert.deepEqual(result.assets, [
    { asset: 'BTC', incoming: '0.1', outgoing: '0.05', fees: '0.0002', net: '+0.0498' },
    { asset: 'ETH', incoming: '0', outgoing: '2', fees: '0', net: '-2' },
    { asset: 'USDT', incoming: '10.6', outgoing: '1', fees: '0.0206', net: '+9.5794' },
  ]);
});

test('legacy zero fees and offsetting trades produce canonical zero, not a signed zero', () => {
  const result = report([
    fill('2', { side: 'SELL', fee: '0.000', feeAsset: 'USDT' }),
    fill('1', { fee: '0.0' }),
  ]);
  assert.deepEqual(result.assets.map(row => row.net), ['0', '0']);
});

test('incomplete mapping or unsupported fee semantics cannot create invented net movements', () => {
  const result = report([
    fill('4', { symbol: 'UNKNOWNUSDT' }),
    fill('3', { fee: '0.21' }),
    fill('2', { feeAsset: 'USDT' }),
    fill('1'),
  ], '1');
  assert.equal(result.included, 1);
  assert.equal(result.excluded, 3);
  assert.equal(result.hasEarlier, true);
  assert.deepEqual(result.unsupportedSymbols, ['UNKNOWNUSDT']);
  assert.deepEqual(result.assets, report([fill('1')]).assets);
});

test('exact arithmetic beyond safe integers retains small nonzero movement', () => {
  const result = report([
    fill('2', { side: 'SELL', quantity: '9007199254740993.0000000000001', price: '1', fee: '0', feeAsset: 'USDT' }),
    fill('1', { quantity: '9007199254740993.0000000000002', price: '1', fee: '0' }),
  ]);
  assert.deepEqual(result.assets.map(row => row.net), ['+0.0000000000001', '-0.0000000000001']);
});

test('empty page has no invented zero balances or lifetime profit', () => {
  assert.deepEqual(report([]), { included: 0, excluded: 0, hasEarlier: false, unsupportedSymbols: [], assets: [] });
});
