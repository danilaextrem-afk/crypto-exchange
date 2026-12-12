import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { parseIndependentSpotBook } from '../independentSpot';
import { spotDepthView } from '../spotDepth';
import type { IndependentSpotBook } from '../independentSpot';

const level = (price: string, quantity: string) => ({ price, quantity });
const book: IndependentSpotBook = {
  symbol: 'BTCUSDT', sequence: '9007199254740993', serverTime: 1796238244000,
  bids: [level('99', '0.1'), level('98', '0.2')],
  asks: [level('101', '0.6'), level('102', '0.4')],
};
test('spread and cumulative depth are exact and visual widths share one scale', () => {
  const result = spotDepthView(book, 5);
  assert.deepEqual(result.spread, { absolute: '2', percent: '2.0000' });
  assert.deepEqual(result.bids.map(row => [row.cumulative, row.widthPercent]), [['0.1', 10], ['0.3', 30]]);
  assert.deepEqual(result.asks.map(row => [row.cumulative, row.widthPercent]), [['0.6', 60], ['1', 100]]);
  assert.equal(result.bidTotal, '0.3');
  assert.equal(result.askTotal, '1');
});
test('depth selections change only visible levels; one-sided and empty books have no synthetic spread', () => {
  const bids = Array.from({ length: 60 }, (_, i) => level(String(100 - i), '1'));
  const deep = { ...book, bids, asks: [] };
  for (const depth of [5, 10, 20, 50] as const) {
    const model = spotDepthView(deep, depth);
    assert.equal(model.bids.length, depth);
    assert.equal(model.bidLevels, 60);
    assert.equal(model.bidTotal, String(depth));
    assert.equal(model.bids.at(-1)?.widthPercent, 100);
    assert.equal(model.spread, null);
  }
  assert.deepEqual(spotDepthView({ ...book, bids: [], asks: [] }, 5), {
    bids: [], asks: [], bidTotal: '0', askTotal: '0', spread: null, bidLevels: 0, askLevels: 0,
  });
});
test('sub-tick spread and balances above Number.MAX_SAFE_INTEGER keep exact precision', () => {
  const deep = { ...book, bids: [level('9007199254740993.00000001', '9007199254740993.00000001'),
    level('9007199254740993.00000000', '0.00000002')], asks: [level('9007199254740993.00000002', '0.01')] };
  assert.ok(parseIndependentSpotBook(deep, book.symbol));
  const model = spotDepthView(deep, 5);
  assert.deepEqual(model.spread, { absolute: '0.00000001', percent: '0.0000' });
  assert.equal(model.bidTotal, '9007199254740993.00000003');
  assert.equal(model.bids.at(-1)?.widthPercent, 100);
});
test('book parser rejects misordered, duplicate, crossed, locked and oversized depth records', () => {
  assert.deepEqual(parseIndependentSpotBook(book, book.symbol), book);
  for (const changed of [
    { bids: book.bids.slice().reverse() }, { asks: book.asks.slice().reverse() },
    { bids: [level('99', '1'), level('99.0', '1')] }, { asks: [level('99', '1')] },
    { asks: [level('98', '1')] }, { bids: [level('9'.repeat(101), '1')] },
    { sequence: '9223372036854775808' },
  ]) assert.equal(parseIndependentSpotBook({ ...book, ...changed }, book.symbol), null);
});
