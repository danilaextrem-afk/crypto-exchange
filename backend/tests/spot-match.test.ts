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
  it('keeps price-time priority across repeated, equivalent and distinct decimal spellings', () => {
    // The cache stays bounded even with hundreds of distinct levels and late repeated values.
    const book: RestingSpotOrder[] = Array.from({ length: 300 }, (_, i) =>
      ask(`level-${i}`, BigInt(i + 1), String(1000 + i), '1'));
    book.push(ask('later', 302n, '9.900', '1.0'), ask('first', 301n, '9.9', '1'),
      ask('best', 303n, '9.899999999999999999999999', '1'));
    assert.deepEqual(planSpotMatch(taker(), book).fills.map(f => [f.makerId, f.price]),
      [['best', '9.899999999999999999999999'], ['first', '9.9'], ['later', '9.9']]);
    assert.equal(book.at(-1)?.remaining, '1');
  });
  it('validates unmatched trailing rows and never reuses parsed values between calls', () => {
    const book = [ask('first', 1n, '9', '3'), ask('late', 2n, '99', '0')];
    assert.throws(() => planSpotMatch(taker(), book), RangeError);
    const valid = [book[0]!, { ...book[1]!, remaining: '1' }];
    assert.equal(planSpotMatch(taker(), valid).filled, '3');
    assert.throws(() => planSpotMatch(taker(), [...valid, ask('late', 3n, '99', '1')]), RangeError);
    assert.throws(() => planSpotMatch(taker(), [...valid, { ...ask('crossed', 3n, '9', '1'), side: 'BUY' }]), RangeError);
  });
  it('rejects malformed or inconsistent orders before planning any fills', () => {
    for (const quantity of ['0', '-1', 'NaN', '1e3']) assert.throws(() => planSpotMatch(taker({ quantity }), []), RangeError);
    assert.throws(() => planSpotMatch(taker(), [ask('a', 1n, '10', '1'), ask('a', 2n, '10', '1')]), RangeError);
    assert.throws(() => planSpotMatch(taker(), [ask('a', 1n, '10', '1'), ask('b', 1n, '10', '1')]), RangeError);
    assert.throws(() => planSpotMatch(taker(), [ask('a', 1n, '10', '1'), { ...ask('b', 2n, '10', '1'), side: 'BUY' }]), RangeError);
  });
});

it('selects the same FIFO head for single fills and sweeps on shuffled multi-level books', () => {
  for (const side of ['BUY', 'SELL'] as const) {
    const book = Array.from({ length: 101 }, (_, i) => {
      const n = (i * 47) % 101 + 1;
      return { ...ask(String(n), BigInt(n), String(10 + n % 7), '1'), side };
    });
    const incoming = taker({ side: side === 'BUY' ? 'SELL' : 'BUY', limitPrice: side === 'BUY' ? '10' : '16' });
    const head = side === 'BUY' ? '6' : '7';
    for (const quantity of ['0.1', '1', '2']) {
      assert.equal(planSpotMatch({ ...incoming, quantity }, book).fills[0]?.makerId, head);
    }
    const own = book.map(order => order.id === head ? { ...order, accountId: incoming.accountId } : order);
    assert.equal(planSpotMatch(incoming, own).reason, 'SELF_TRADE_PREVENTED');
    assert.equal(planSpotMatch({ ...incoming, tif: 'FOK' }, own).filled, '0');
  }
});
