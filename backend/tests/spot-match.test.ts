import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { planSpotMatch } from '../src/exchange/spot-match.ts';
import type { IncomingSpotOrder, RestingSpotOrder } from '../src/exchange/spot-match.ts';

const taker = (over: Partial<IncomingSpotOrder> = {}): IncomingSpotOrder =>
  ({ id: 't', accountId: 'buyer', side: 'BUY', quantity: '3', limitPrice: '10', tif: 'GTC', ...over });
const ask = (id: string, sequence: bigint, price: string, remaining: string, accountId = 'seller'): RestingSpotOrder =>
  ({ id, accountId, side: 'SELL', price, remaining, sequence });

describe('independent spot matching', () => {
  it('uses best price first, then FIFO sequence, with maker prices and partial fills', () => {
    const book = [ask('later', 3n, '10', '2'), ask('best', 2n, '9', '1'), ask('first', 1n, '10', '1')];
    const result = planSpotMatch(taker(), book);
    assert.deepEqual(result.fills.map(({ makerId, price, quantity, makerRemaining }) =>
      [makerId, price, quantity, makerRemaining]), [['best', '9', '1', '0'], ['first', '10', '1', '0'], ['later', '10', '1', '1']]);
    assert.equal(result.filled, '3');
    assert.equal(result.reason, 'COMPLETE');
    assert.equal(book[0]?.remaining, '2');
  });
  it('SELL consumes highest bid first without crossing the limit', () => {
    const book = [ask('low', 1n, '9', '2'), ask('high', 2n, '11', '1'), ask('mid', 3n, '10', '1')]
      .map((order): RestingSpotOrder => ({ ...order, side: 'BUY' }));
    const r = planSpotMatch(taker({ side: 'SELL' }), book);
    assert.deepEqual(r.fills.map(f => f.makerId), ['high', 'mid']);
    assert.equal(r.resting, '1');
  });
  it('uses exact decimals and conserves quantity without floating point rounding', () => {
    const r = planSpotMatch(taker({ quantity: '0.3' }), [ask('a', 1n, '9', '0.1'), ask('b', 2n, '10', '0.2')]);
    assert.equal(r.filled, '0.3');
    assert.equal(r.resting, '0');
    assert.equal(r.cancelled, '0');
  });
  it('IOC cancels the remainder and GTC rests it', () => {
    const book = [ask('a', 1n, '10', '1')];
    assert.equal(planSpotMatch(taker({ tif: 'IOC' }), book).cancelled, '2');
    assert.equal(planSpotMatch(taker(), book).resting, '2');
  });
  it('FOK is all-or-nothing; post-only refuses a marketable limit', () => {
    const book = [ask('a', 1n, '10', '1')];
    const failed = planSpotMatch(taker({ tif: 'FOK' }), book);
    assert.deepEqual(failed.fills, []);
    assert.equal(failed.cancelled, '3');
    assert.equal(planSpotMatch(taker({ tif: 'FOK', quantity: '1' }), book).filled, '1');
    assert.equal(planSpotMatch(taker({ tif: 'POST_ONLY' }), book).reason, 'POST_ONLY_WOULD_TRADE');
    assert.equal(planSpotMatch(taker({ tif: 'POST_ONLY', limitPrice: '9' }), book).resting, '3');
  });
  it('self-trade prevention stops at own maker; never jumps the queue', () => {
    const book = [ask('a', 1n, '9', '1'), ask('own', 2n, '10', '1', 'buyer'), ask('b', 3n, '10', '3')];
    const r = planSpotMatch(taker(), book);
    assert.deepEqual(r.fills.map(f => f.makerId), ['a']);
    assert.equal(r.cancelled, '2');
    assert.equal(r.reason, 'SELF_TRADE_PREVENTED');
    assert.deepEqual(planSpotMatch(taker({ tif: 'FOK' }), book).fills, []);
  });
  it('rejects malformed or inconsistent orders before planning any fills', () => {
    for (const quantity of ['0', '-1', 'NaN', '1e3']) assert.throws(() => planSpotMatch(taker({ quantity }), []), RangeError);
    assert.throws(() => planSpotMatch(taker(), [ask('a', 1n, '10', '1'), ask('a', 2n, '10', '1')]), RangeError);
    assert.throws(() => planSpotMatch(taker(), [ask('a', 1n, '10', '1'), ask('b', 1n, '10', '1')]), RangeError);
    assert.throws(() => planSpotMatch(taker(), [ask('a', 1n, '10', '1'), { ...ask('b', 2n, '10', '1'), side: 'BUY' }]), RangeError);
  });
});

it('a single sufficient maker wins on exact price then FIFO, including an own maker', () => {
  const lower = '9007199254740993.000000000000000001';
  const higher = '9007199254740993.000000000000000002';
  for (const side of ['BUY', 'SELL'] as const) {
    const price = side === 'BUY' ? lower : higher;
    const other = side === 'BUY' ? higher : lower;
    const book = [ask('worse', 1n, other, '2'), ask('later', 3n, price, '2'), ask('first', 2n, price, '2')]
      .map((order): RestingSpotOrder => ({ ...order, side: side === 'BUY' ? 'SELL' : 'BUY' }));
    const incoming = taker({ side, quantity: '0.25', limitPrice: other });
    assert.deepEqual(planSpotMatch(incoming, book).fills, [
      { makerId: 'first', takerId: 't', price, quantity: '0.25', makerRemaining: '1.75' },
    ]);
    const own = book.map(order => order.id === 'first' ? { ...order, accountId: 'buyer' } : order);
    const prevented = planSpotMatch(incoming, own);
    assert.equal(prevented.reason, 'SELF_TRADE_PREVENTED');
    assert.deepEqual(prevented.fills, []);
  }
});
