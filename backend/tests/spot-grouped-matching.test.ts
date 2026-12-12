import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDatabase } from '../src/db/database.ts';
import { SpotCommandQueue } from '../src/exchange/spot-command-queue.ts';
import { SpotLedger } from '../src/exchange/spot-ledger.ts';
import { planSpotMatch, type RestingSpotOrder, type SpotSide, type SpotTif } from '../src/exchange/spot-match.ts';
import { SpotSettlement } from '../src/exchange/spot-settlement.ts';
import { checkIntegrity } from '../src/ops/integrity.ts';

const market = { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', tickSize: '0.01', quantityStep: '0.1', minNotional: '0.1' };

test('grouped settlement agrees with a full book for interleaved makers, partial fills and sweeps', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const ledger = new SpotLedger(db);
  const worker = new SpotSettlement(db, market, () => 1000);
  const queue = new SpotCommandQueue(db, () => 1000);
  for (const owner of ['a', 'b', 'c', 'd']) for (const asset of ['BTC', 'USDT']) {
    ledger.issueSandbox(owner + asset, owner, asset, '100000');
  }
  let key = 0;
  function place(accountId: string, side: SpotSide, limitPrice: string, quantity: string, tif: SpotTif) {
    const command = { kind: 'place', symbol: market.symbol, side, limitPrice, quantity, tif } as const;
    const token = String(++key);
    const { sequence: id } = queue.enqueue(accountId, token, command);
    const rows = db.all<Omit<RestingSpotOrder, 'sequence'>>(
      `SELECT CAST(seq AS TEXT) AS id, account_id AS accountId, side, price, resting AS remaining
       FROM exchange_spot_orders WHERE resting <> '0' ORDER BY seq DESC`);
    const plan = planSpotMatch({ ...command, id, accountId }, rows.map(row => ({ ...row, sequence: BigInt(row.id) })));
    assert.equal(worker.processNext(), id);
    const { fills, ...result } = plan;
    assert.deepEqual(queue.enqueue(accountId, token, command).result, { orderId: id, ...result });
    const trades = db.all(
      `SELECT CAST(t.maker_seq AS TEXT) AS makerId, t.price, t.quantity, m.resting AS makerRemaining
       FROM exchange_spot_trades t JOIN exchange_spot_orders m ON m.seq = t.maker_seq
       WHERE t.taker_seq = ? ORDER BY t.id`, id);
    assert.deepEqual(trades.map(row => ({ ...row })), fills.map(({ takerId: _, ...fill }) => fill));
  }
  for (let i = 0; i < 12; i++) {
    place('c', 'SELL', '10', '2', 'GTC');
    place('a', 'SELL', '10', '2', 'GTC');
    place('b', 'BUY', '9.99', '1', 'GTC');
    place('d', 'BUY', '9.99', '1', 'GTC');
  }
  place('d', 'BUY', '10', '1', 'IOC');
  place('a', 'BUY', '10', '3', 'FOK');
  place('c', 'SELL', '9.99', '5', 'FOK');
  let seed = 92;
  const pick = <T>(values: readonly T[]) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return values[Math.floor(seed / 2 ** 32 * values.length)]!;
  };
  for (let i = 0; i < 350; i++) {
    place(pick(['a', 'b', 'c', 'd']), pick(['BUY', 'SELL'] as const), pick(['9', '9.99', '10', '10.01', '11']),
      pick(['0.1', '0.5', '1', '2', '3', '7']), pick(['FOK', 'IOC', 'GTC', 'POST_ONLY'] as const));
  }
  assert.deepEqual(ledger.reconcile(), []);
  assert.deepEqual(checkIntegrity(db, () => 1000, true).violations, []);
});

test('a malformed non-crossing group blocks settlement without consuming the command', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const ledger = new SpotLedger(db);
  const worker = new SpotSettlement(db, market);
  const queue = new SpotCommandQueue(db);
  ledger.issueSandbox('base', 'seller', 'BTC', '4');
  ledger.issueSandbox('quote', 'buyer', 'USDT', '10');
  const ask = { kind: 'place', symbol: market.symbol, side: 'SELL', quantity: '1', limitPrice: '10', tif: 'GTC' } as const;
  for (let i = 0; i < 4; i++) {
    queue.enqueue('seller', String(i), { ...ask, limitPrice: i < 2 ? '10' : '11' });
    worker.processNext();
  }
  db.run("UPDATE exchange_spot_orders SET resting = 'invalid' WHERE price = '11'");
  const bid = queue.enqueue('buyer', 'bid', { ...ask, side: 'BUY' });
  assert.throws(() => worker.processNext());
  assert.equal(queue.get('buyer', bid.sequence)?.state, 'PENDING');
  assert.equal(db.get('SELECT * FROM exchange_spot_trades'), undefined);
  db.run("UPDATE exchange_spot_orders SET resting = '1' WHERE price = '11'");
  assert.equal(worker.processNext(), bid.sequence);
  assert.equal(worker.processNext(), null);
  assert.equal(db.get('SELECT maker_seq FROM exchange_spot_trades')?.maker_seq, 1);
  assert.deepEqual(ledger.reconcile(), []);
});

test('a large distinct book never trades from a truncated group probe', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const ledger = new SpotLedger(db);
  const worker = new SpotSettlement(db, market);
  const queue = new SpotCommandQueue(db);
  ledger.issueSandbox('base', 'seller', 'BTC', '101');
  ledger.issueSandbox('quote', 'buyer', 'USDT', '100');
  const ask = { kind: 'place', symbol: market.symbol, side: 'SELL', quantity: '1', tif: 'GTC' } as const;
  // The cheapest price sorts last as text in this index.
  for (let price = 10; price < 90; price++) {
    queue.enqueue('seller', String(price), { ...ask, limitPrice: String(price) });
    worker.processNext();
  }
  const last = queue.enqueue('seller', 'cheap', { ...ask, limitPrice: '9' });
  assert.equal(worker.processNext(), last.sequence);
  queue.enqueue('buyer', 'take', { ...ask, side: 'BUY', limitPrice: '10', quantity: '2', tif: 'FOK' });
  worker.processNext();
  assert.deepEqual(db.all('SELECT CAST(maker_seq AS TEXT) AS maker FROM exchange_spot_trades ORDER BY id')
    .map(row => row.maker), [last.sequence, '1']);
  assert.deepEqual(ledger.reconcile(), []);
});
