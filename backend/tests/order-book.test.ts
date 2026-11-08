import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { needsResync, OrderBook } from '../src/order-book/order-book.ts';
import { levels } from './helpers.ts';

function freshBook(): OrderBook {
  const book = new OrderBook(100);
  const status = book.applySnapshot({
    updateId: 100,
    bids: levels([['60000.00', '1'], ['59999.50', '2'], ['59999.00', '3']]),
    asks: levels([['60000.50', '1'], ['60001.00', '2'], ['60001.50', '3']]),
  });
  assert.equal(status, 'applied');
  return book;
}

describe('OrderBook snapshot/delta', () => {
  it('builds sorted sides from a snapshot', () => {
    const book = freshBook();
    assert.deepEqual(book.bids().map((l) => l.price.toString()), ['60000', '59999.5', '59999']);
    assert.deepEqual(book.asks().map((l) => l.price.toString()), ['60000.5', '60001', '60001.5']);
    assert.equal(book.bestBid()?.price.toString(), '60000');
    assert.equal(book.bestAsk()?.price.toString(), '60000.5');
    assert.equal(book.lastUpdateId, 100);
    assert.equal(book.synced, true);
  });

  it('ignores zero-size levels in a snapshot', () => {
    const book = new OrderBook(10);
    book.applySnapshot({ updateId: 5, bids: levels([['10', '0'], ['9', '1']]), asks: levels([['11', '1']]) });
    assert.equal(book.bids().length, 1);
  });

  it('applies deltas: update, insert and delete', () => {
    const book = freshBook();
    const status = book.applyDelta({
      updateId: 101,
      bids: levels([['60000.00', '5'], ['59998.00', '1'], ['59999.50', '0']]),
      asks: levels([['60000.50', '0'], ['60002.00', '4']]),
    });
    assert.equal(status, 'applied');
    assert.deepEqual(book.bids().map((l) => [l.price.toString(), l.size.toString()]), [['60000', '5'], ['59999', '3'], ['59998', '1']]);
    assert.deepEqual(book.asks().map((l) => l.price.toString()), ['60001', '60001.5', '60002']);
    assert.equal(book.lastUpdateId, 101);
  });

  it('treats "59999.50" and "59999.5000" as the same level', () => {
    const book = freshBook();
    assert.equal(book.applyDelta({ updateId: 101, bids: levels([['59999.5000', '9']]), asks: [] }), 'applied');
    const same = book.bids().filter((l) => l.price.toString() === '59999.5');
    assert.equal(same.length, 1);
    assert.equal(same[0]?.size.toString(), '9');
    assert.equal(book.bids().length, 3);
  });

  it('deleting a level that does not exist is harmless', () => {
    const book = freshBook();
    assert.equal(book.applyDelta({ updateId: 101, bids: levels([['1.00', '0']]), asks: [] }), 'applied');
    assert.equal(book.bids().length, 3);
  });

  it('skips duplicate or old deltas without touching the book', () => {
    const book = freshBook();
    assert.equal(book.applyDelta({ updateId: 100, bids: levels([['60000.00', '99']]), asks: [] }), 'ignored_stale');
    assert.equal(book.applyDelta({ updateId: 99, bids: levels([['60000.00', '99']]), asks: [] }), 'ignored_stale');
    assert.equal(book.bestBid()?.size.toString(), '1');
    assert.equal(book.synced, true);
  });

  it('detects a sequence gap, clears the book and requires a resync', () => {
    const book = freshBook();
    const status = book.applyDelta({ updateId: 102, bids: levels([['60000.00', '99']]), asks: [] });
    assert.equal(status, 'gap');
    assert.equal(needsResync(status), true);
    assert.equal(book.synced, false);
    assert.equal(book.bids().length, 0);
  });

  it('does not accept deltas before the first snapshot', () => {
    const book = new OrderBook(10);
    assert.equal(book.applyDelta({ updateId: 1, bids: levels([['1', '1']]), asks: [] }), 'ignored_unsynced');
    assert.equal(needsResync('ignored_unsynced'), false);
  });

  it('treats u = 1 on a delta as a service restart', () => {
    const book = freshBook();
    assert.equal(book.applyDelta({ updateId: 1, bids: [], asks: [] }), 'restart');
    assert.equal(book.synced, false);
  });

  it('detects a crossed book after a delta and clears it', () => {
    const book = freshBook();
    const status = book.applyDelta({ updateId: 101, bids: levels([['60001.00', '1']]), asks: [] });
    assert.equal(status, 'crossed');
    assert.equal(book.synced, false);
  });

  it('rejects a crossed snapshot', () => {
    const book = new OrderBook(10);
    const status = book.applySnapshot({ updateId: 1, bids: levels([['10', '1']]), asks: levels([['10', '1']]) });
    assert.equal(status, 'crossed');
    assert.equal(book.synced, false);
  });

  it('refuses unbounded growth', () => {
    const book = new OrderBook(2);
    const status = book.applySnapshot({ updateId: 1, bids: levels([['3', '1'], ['2', '1'], ['1', '1']]), asks: [] });
    assert.equal(status, 'overflow');
    const small = new OrderBook(2);
    small.applySnapshot({ updateId: 1, bids: levels([['2', '1'], ['1', '1']]), asks: levels([['5', '1']]) });
    assert.equal(small.applyDelta({ updateId: 2, bids: levels([['1.5', '1']]), asks: [] }), 'overflow');
  });

  it('a new snapshot overwrites the old book completely', () => {
    const book = freshBook();
    book.applySnapshot({ updateId: 7, bids: levels([['50000', '1']]), asks: levels([['50001', '1']]) });
    assert.equal(book.bids().length, 1);
    assert.equal(book.lastUpdateId, 7);
    assert.equal(book.applyDelta({ updateId: 8, bids: levels([['50000', '2']]), asks: [] }), 'applied');
  });

  it('returns depth-limited views', () => {
    const book = freshBook();
    assert.equal(book.bids(2).length, 2);
    assert.equal(book.asks(1).length, 1);
  });
});
