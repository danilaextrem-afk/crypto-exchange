import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Decimal } from '../src/common/decimal.ts';
import { openDatabase } from '../src/db/database.ts';
import { SpotCommandQueue } from '../src/exchange/spot-command-queue.ts';
import { SPOT_FEE_ACCOUNT } from '../src/exchange/spot-fees.ts';
import { SpotLedger } from '../src/exchange/spot-ledger.ts';
import { SpotSettlement } from '../src/exchange/spot-settlement.ts';
import { checkIntegrity } from '../src/ops/integrity.ts';

const market = { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', tickSize: '0.01', quantityStep: '0.001', minNotional: '1' };
const sell = { kind: 'place', symbol: market.symbol, side: 'SELL', limitPrice: '10', quantity: '2', tif: 'GTC' } as const;
const buy = { ...sell, side: 'BUY', limitPrice: '12', quantity: '3' } as const;
const cancel = (orderId: string) => ({ kind: 'cancel', symbol: market.symbol, orderId } as const);

test('sandbox spot settles at maker price, restores depth on restart and refunds both paths', () => {
  const directory = mkdtempSync(join(tmpdir(), 'veltrix-settlement-'));
  const path = join(directory, 'spot.sqlite');
  let db = openDatabase(path);
  try {
    let ledger = new SpotLedger(db);
    let queue = new SpotCommandQueue(db);
    let worker = new SpotSettlement(db, market, () => 1000);
    ledger.issueSandbox('alice:BTC', 'alice', 'BTC', '3');
    ledger.issueSandbox('bob:USDT', 'bob', 'USDT', '40');
    const maker = queue.enqueue('alice', 'offer', sell);
    assert.equal(worker.processNext(), maker.sequence);
    assert.deepEqual(worker.snapshot(), { symbol: market.symbol, sequence: '1', serverTime: 1000, bids: [],
      asks: [{ price: '10', quantity: '2' }] });
    const taker = queue.enqueue('bob', 'bid', buy);
    db.close();
    db = openDatabase(path);
    ledger = new SpotLedger(db);
    queue = new SpotCommandQueue(db);
    worker = new SpotSettlement(db, market, () => 1000);
    assert.equal(worker.processNext(), taker.sequence);
    assert.deepEqual(queue.enqueue('bob', 'bid', buy).result, { orderId: taker.sequence, filled: '2',
      resting: '1', cancelled: '0', reason: 'RESTING' });
    assert.equal(ledger.balance({ accountId: 'alice', bucket: 'AVAILABLE' }, 'USDT'), '19.98');
    assert.equal(ledger.balance({ accountId: 'bob', bucket: 'AVAILABLE' }, 'USDT'), '8');
    assert.equal(ledger.balance({ accountId: 'bob', bucket: 'AVAILABLE' }, 'BTC'), '1.996');
    assert.equal(ledger.balance({ accountId: SPOT_FEE_ACCOUNT, bucket: 'AVAILABLE' }, 'USDT'), '0.02');
    assert.equal(ledger.balance({ accountId: SPOT_FEE_ACCOUNT, bucket: 'AVAILABLE' }, 'BTC'), '0.004');
    assert.deepEqual(worker.snapshot(), { symbol: market.symbol, sequence: '3', serverTime: 1000, asks: [],
      bids: [{ price: '12', quantity: '1' }] });
    assert.deepEqual(queue.readEvents(market.symbol, '1'), [
      { sequence: '2', payload: { kind: 'trade', id: '1', symbol: market.symbol, price: '10', quantity: '2', takerSide: 'BUY', executedAt: 1000 } },
      { sequence: '3', payload: { kind: 'book' } },
    ]);
    queue.enqueue('alice', 'wrong-owner', cancel(taker.sequence));
    worker.processNext();
    assert.deepEqual(queue.enqueue('alice', 'wrong-owner', cancel(taker.sequence)).result, { reason: 'ORDER_NOT_OPEN' });
    queue.enqueue('bob', 'cancel', cancel(taker.sequence));
    worker.processNext();
    assert.equal(ledger.balance({ accountId: 'bob', bucket: 'AVAILABLE' }, 'USDT'), '20');
    assert.equal(ledger.balance({ accountId: 'bob', bucket: 'LOCKED' }, 'USDT'), '0');
    assert.deepEqual(worker.snapshot(), { symbol: market.symbol, sequence: '4', serverTime: 1000, asks: [], bids: [] });
    assert.deepEqual(ledger.reconcile(), []);
    assert.throws(() => new SpotSettlement(db, { ...market, tickSize: '1' }), /rules differ/);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('sandbox spot rejects malformed or underfunded orders and never publishes a failed fill', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const queue = new SpotCommandQueue(db);
  const ledger = new SpotLedger(db);
  const worker = new SpotSettlement(db, market, () => 1000);
  ledger.issueSandbox('alice:BTC', 'alice', 'BTC', '2');
  queue.enqueue('alice', 'offer', sell);
  worker.processNext();
  const submit = (key: string, order: Parameters<SpotCommandQueue['enqueue']>[2]) => {
    queue.enqueue('bob', key, order);
    worker.processNext();
    return queue.enqueue('bob', key, order).result;
  };
  assert.deepEqual(submit('invalid', { ...buy, quantity: '1.0001' }), { reason: 'INVALID_ORDER' });
  assert.deepEqual(submit('underfunded', buy), { reason: 'INSUFFICIENT_FUNDS' });
  assert.match(JSON.stringify(submit('fok', { ...buy, tif: 'FOK' })), /FOK_UNFILLED/);
  assert.match(JSON.stringify(submit('post-only', { ...buy, tif: 'POST_ONLY' })), /POST_ONLY_WOULD_TRADE/);
  assert.deepEqual(queue.readEvents(market.symbol, '1'), []);
  assert.equal(ledger.balance({ accountId: 'alice', bucket: 'LOCKED' }, 'BTC'), '2');
  assert.equal(ledger.balance({ accountId: SPOT_FEE_ACCOUNT, bucket: 'AVAILABLE' }, 'BTC'), '0');
  assert.equal(ledger.balance({ accountId: SPOT_FEE_ACCOUNT, bucket: 'AVAILABLE' }, 'USDT'), '0');
  assert.deepEqual(ledger.reconcile(), []);
});

test('sandbox spot refuses same-account execution and stops before consuming maker liquidity', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const queue = new SpotCommandQueue(db);
  const ledger = new SpotLedger(db);
  const worker = new SpotSettlement(db, market, () => 1000);
  ledger.issueSandbox('alice:BTC', 'alice', 'BTC', '2');
  ledger.issueSandbox('alice:USDT', 'alice', 'USDT', '100');
  queue.enqueue('alice', 'offer', sell);
  worker.processNext();
  queue.enqueue('alice', 'bid', buy);
  worker.processNext();
  assert.match(JSON.stringify(queue.enqueue('alice', 'bid', buy).result), /SELF_TRADE_PREVENTED/);
  assert.equal(ledger.balance({ accountId: 'alice', bucket: 'AVAILABLE' }, 'USDT'), '100');
  assert.deepEqual(queue.readEvents(market.symbol, '1'), []);
  assert.equal(worker.snapshot().asks[0]?.quantity, '2');
});

test('a failure after posting settlement rolls back fills, private trades, ledger and public events', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const queue = new SpotCommandQueue(db);
  const ledger = new SpotLedger(db);
  let now = 1000;
  const worker = new SpotSettlement(db, market, () => now);
  ledger.issueSandbox('alice:BTC', 'alice', 'BTC', '2');
  ledger.issueSandbox('bob:USDT', 'bob', 'USDT', '36');
  queue.enqueue('alice', 'offer', sell);
  worker.processNext();
  const command = { ...buy, tif: 'IOC' } as const;
  queue.enqueue('bob', 'bid', command);
  now = -1;
  assert.throws(() => worker.processNext(), /Invalid spot clock/);
  assert.deepEqual(db.all('SELECT id FROM exchange_spot_trades'), []);
  assert.equal(queue.enqueue('bob', 'bid', command).state, 'PENDING');
  assert.equal(ledger.balance({ accountId: 'bob', bucket: 'AVAILABLE' }, 'USDT'), '36');
  assert.equal(ledger.balance({ accountId: 'alice', bucket: 'LOCKED' }, 'BTC'), '2');
  assert.deepEqual(queue.readEvents(market.symbol, '1'), []);
  now = 2000;
  worker.processNext();
  assert.match(JSON.stringify(queue.enqueue('bob', 'bid', command).result), /IOC_REMAINDER/);
  assert.equal(ledger.balance({ accountId: 'bob', bucket: 'AVAILABLE' }, 'USDT'), '16');
  assert.equal(db.get<{ id: number }>('SELECT id FROM exchange_spot_trades')?.id, 1);
  assert.equal(ledger.balance({ accountId: SPOT_FEE_ACCOUNT, bucket: 'AVAILABLE' }, 'BTC'), '0.004');
  assert.equal(ledger.balance({ accountId: SPOT_FEE_ACCOUNT, bucket: 'AVAILABLE' }, 'USDT'), '0.02');
  assert.deepEqual(ledger.reconcile(), []);
});

test('sandbox settlement conserves both assets over varied exact limit prices and partial executions', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const queue = new SpotCommandQueue(db);
  const ledger = new SpotLedger(db);
  const worker = new SpotSettlement(db, market, () => 1000);
  ledger.issueSandbox('alice:BTC', 'alice', 'BTC', '200');
  ledger.issueSandbox('bob:USDT', 'bob', 'USDT', '20000');
  let transferredBase = 0;
  let transferredQuoteCents = 0;
  for (let example = 1; example <= 80; example += 1) {
    const quantity = example % 4 + 1;
    const makerQuantity = example % 3 + 1;
    const askCents = 100 + example * 7;
    const ask = (askCents / 100).toFixed(2);
    queue.enqueue('alice', `sell:${example}`, { ...sell, tif: 'POST_ONLY', limitPrice: ask, quantity: String(makerQuantity) });
    worker.processNext();
    queue.enqueue('bob', `buy:${example}`, { ...buy, tif: 'IOC', limitPrice: '10', quantity: String(quantity) });
    worker.processNext();
    const maker = queue.enqueue('alice', `sell:${example}`, { ...sell, tif: 'POST_ONLY', limitPrice: ask, quantity: String(makerQuantity) });
    queue.enqueue('alice', `cancel:${example}`, cancel(maker.sequence));
    worker.processNext();
    transferredBase += Math.min(quantity, makerQuantity);
    transferredQuoteCents += Math.min(quantity, makerQuantity) * askCents;
  }
  const withFees = (userId: string, asset: string) => Decimal.parse(ledger.balance({ accountId: userId, bucket: 'AVAILABLE' }, asset))
    .add(Decimal.parse(ledger.balance({ accountId: SPOT_FEE_ACCOUNT, bucket: 'AVAILABLE' }, asset))).toString();
  assert.equal(withFees('alice', 'USDT'), Decimal.fromInt(transferredQuoteCents).percentOf(Decimal.ONE).toString());
  assert.equal(withFees('bob', 'BTC'), String(transferredBase));
  assert.deepEqual(worker.snapshot().asks, []);
  assert.deepEqual(ledger.reconcile(), []);
});

test('buy maker and sell taker fees round down and reconcile with fills and open reserves', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const ledger = new SpotLedger(db);
  const queue = new SpotCommandQueue(db);
  const worker = new SpotSettlement(db, { ...market, quantityStep: '0.00000001' }, () => 1000);
  ledger.issueSandbox('buyer', 'bob', 'USDT', '10');
  ledger.issueSandbox('seller', 'alice', 'BTC', '1');
  queue.enqueue('bob', 'bid', { ...buy, limitPrice: '10.01', quantity: '0.2' });
  queue.enqueue('alice', 'ask', { ...sell, limitPrice: '10.01', quantity: '0.10000003' });
  worker.processNext();
  worker.processNext();
  const feeBalance = (asset: string) => ledger.balance({ accountId: SPOT_FEE_ACCOUNT, bucket: 'AVAILABLE' }, asset);
  assert.equal(feeBalance('BTC'), '0.0001');
  assert.equal(feeBalance('USDT'), '0.002002');
  assert.equal(ledger.balance({ accountId: 'bob', bucket: 'AVAILABLE' }, 'BTC'), '0.09990003');
  assert.equal(ledger.balance({ accountId: 'alice', bucket: 'AVAILABLE' }, 'USDT'), '0.9989983003');
  assert.deepEqual({ ...db.get('SELECT maker_fee, taker_fee FROM exchange_spot_trades') },
    { maker_fee: '0.0001', taker_fee: '0.002002' });
  assert.equal(checkIntegrity(db, () => 1000, true).ok, true);

  db.run("UPDATE exchange_spot_orders SET resting = '0.01' WHERE seq = 1");
  db.run("UPDATE exchange_spot_trades SET taker_fee = '0' WHERE id = 1");
  assert.deepEqual(checkIntegrity(db, () => 1000, true).violations.map(({ check }) => check).sort(),
    ['spot_fees_vs_trades', 'spot_locked_vs_orders']);
});

test('matching identical makers preserves FIFO, a later better price and multi-maker FOK', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const worker = new SpotSettlement(db, market);
  const queue = new SpotCommandQueue(db);
  const ledger = new SpotLedger(db);
  ledger.issueSandbox('makers', 'alice', 'BTC', '8');
  ledger.issueSandbox('taker', 'bob', 'USDT', '100');
  const place = (account: string, key: string, order: Parameters<SpotCommandQueue['enqueue']>[2]) => {
    const { sequence } = queue.enqueue(account, key, order);
    assert.equal(worker.processNext(), sequence);
    return sequence;
  };
  const oldest = place('alice', 'first', sell);
  const second = place('alice', 'second', sell);
  const third = place('alice', 'third', sell);
  place('bob', 'take-first', { ...buy, quantity: '2' });
  const cheaper = place('alice', 'better', { ...sell, limitPrice: '9.99' });
  place('bob', 'take-best', { ...buy, quantity: '2' });
  place('bob', 'sweep', { ...buy, quantity: '4', tif: 'FOK' });
  assert.deepEqual(db.all<{ maker: string }>('SELECT CAST(maker_seq AS TEXT) AS maker FROM exchange_spot_trades ORDER BY id')
    .map(row => row.maker), [oldest, cheaper, second, third]);
  assert.deepEqual(worker.snapshot().asks, []);
  assert.deepEqual(ledger.reconcile(), []);
});
