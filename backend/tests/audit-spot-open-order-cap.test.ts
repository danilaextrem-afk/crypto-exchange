/**
 * Security audit SA-02: one account must not be able to fill the spot book with an unbounded number of resting orders
 * (every placement may scan the book). The sandbox now refuses an order that would REST once the account already has
 * MAX open ones; orders that do not rest (fill at once, IOC, FOK) and other accounts are unaffected.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDatabase } from '../src/db/database.ts';
import { SpotCommandQueue } from '../src/exchange/spot-command-queue.ts';
import { SpotLedger } from '../src/exchange/spot-ledger.ts';
import { SpotSettlement } from '../src/exchange/spot-settlement.ts';

const market = { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', tickSize: '0.01', quantityStep: '0.001', minNotional: '1' };
const bid = (price: string, quantity = '1', tif: 'GTC' | 'IOC' = 'GTC') => ({ kind: 'place', symbol: market.symbol, side: 'BUY', limitPrice: price, quantity, tif }) as const;

test('an account cannot rest more than the cap of orders; cancel frees a slot; others and non-resting orders are not blocked', () => {
  const db = openDatabase(':memory:');
  try {
    const ledger = new SpotLedger(db);
    const queue = new SpotCommandQueue(db);
    const worker = new SpotSettlement(db, market, () => 1000);
    ledger.issueSandbox('a:USDT', 'alice', 'USDT', '100000');
    ledger.issueSandbox('b:USDT', 'bob', 'USDT', '100000');
    ledger.issueSandbox('c:BTC', 'carol', 'BTC', '10');
    const submit = (user: string, key: string, order: Parameters<SpotCommandQueue['enqueue']>[2]) => {
      queue.enqueue(user, key, order);
      worker.processNext();
      return queue.enqueue(user, key, order).result as { orderId?: string; reason: string };
    };
    const ids: string[] = [];
    for (let i = 1; i <= 50; i++) {
      const r = submit('alice', `rest-${i}`, bid(String(i)));
      assert.equal(r.reason, 'RESTING', `order ${i}`);
      ids.push(r.orderId as string);
    }
    assert.deepEqual(submit('alice', 'rest-51', bid('60')), { reason: 'TOO_MANY_OPEN_ORDERS' });
    assert.equal(ledger.balance({ accountId: 'alice', bucket: 'LOCKED' }, 'USDT'), String((50 * 51) / 2), 'a refused order reserves nothing');

    assert.equal(submit('bob', 'bob-1', bid('1')).reason, 'RESTING', 'another account has its own budget');

    submit('alice', 'cancel-1', { kind: 'cancel', symbol: market.symbol, orderId: ids[0] as string });
    assert.equal(submit('alice', 'rest-52', bid('61')).reason, 'RESTING', 'a cancel frees a slot');
    assert.deepEqual(submit('alice', 'rest-53', bid('62')), { reason: 'TOO_MANY_OPEN_ORDERS' });

    // At the cap, an order that does not rest still works: carol sells into alice's best bid and alice's IOC is not blocked either.
    assert.equal(submit('carol', 'carol-1', { kind: 'place', symbol: market.symbol, side: 'SELL', limitPrice: '61', quantity: '1', tif: 'GTC' }).reason, 'COMPLETE');
    assert.notEqual(submit('alice', 'ioc-1', bid('1', '1', 'IOC')).reason, 'TOO_MANY_OPEN_ORDERS', 'an IOC order never rests, so the cap does not apply');
  } finally {
    db.close();
  }
});
