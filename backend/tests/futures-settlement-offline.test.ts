import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDatabase } from '../src/db/database.ts';
import { SandboxFuturesSettlement } from '../src/exchange/futures-settlement.ts';
import type { FuturesCommand, FuturesInstrument } from '../src/exchange/futures-settlement.ts';

const instrument: FuturesInstrument = {
  symbol: 'BTCUSDT-PERP', tickSize: '0.01', lotSize: '0.1', minPrice: '1', maxPrice: '100',
  leverage: 5, feePercent: '0.1', quoteScale: 2,
};

function place(side: 'BUY' | 'SELL', limitPrice: string, quantity: string): FuturesCommand {
  return { kind: 'place', side, limitPrice, quantity };
}

function execute(worker: SandboxFuturesSettlement, owner: string, key: string, command: FuturesCommand) {
  const pending = worker.enqueue(owner, key, command);
  assert.equal(pending.replayed, false);
  assert.equal(pending.result, null);
  assert.equal(worker.processNext(), pending.sequence);
  const completed = worker.enqueue(owner, key, command);
  assert.equal(completed.replayed, true);
  assert.equal(completed.sequence, pending.sequence);
  assert.notEqual(completed.result, null);
  return completed;
}

test('executes both sides by price and FIFO with independent locks and exact fees', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const worker = new SandboxFuturesSettlement(db, instrument);
  for (const owner of ['alice', 'bob', 'carol', 'sue']) worker.issueSandbox(owner, owner, '100');
  const alice = execute(worker, 'alice', 'order', place('BUY', '80', '0.2'));
  const bob = execute(worker, 'bob', 'order', place('BUY', '90', '0.1'));
  const carol = execute(worker, 'carol', 'order', place('BUY', '90', '0.2'));
  const sue = execute(worker, 'sue', 'order', place('SELL', '70', '0.4'));
  assert.deepEqual(worker.fills().map(({ maker, taker, buyer, seller, price, quantity, marginPerSide, feePerSide }) =>
    [maker, taker, buyer, seller, price, quantity, marginPerSide, feePerSide]), [
    [bob.sequence, sue.sequence, 'bob', 'sue', '90', '0.1', '1.8', '0.01'],
    [carol.sequence, sue.sequence, 'carol', 'sue', '90', '0.2', '3.6', '0.02'],
    [alice.sequence, sue.sequence, 'alice', 'sue', '80', '0.1', '1.6', '0.01'],
  ]);
  assert.deepEqual(worker.balance('sue'), { available: '92.96', orderLocked: '0', positionLocked: '7' });
  assert.deepEqual(worker.balance('alice'), { available: '96.38', orderLocked: '2.01', positionLocked: '1.6' });
  assert.deepEqual(execute(worker, 'sue', 'wrong-owner', { kind: 'cancel', orderId: alice.sequence }).result, { reason: 'ORDER_NOT_OPEN' });
  const cancel = { kind: 'cancel', orderId: alice.sequence } as const;
  assert.deepEqual(execute(worker, 'alice', 'cancel', cancel).result,
    { reason: 'CANCELLED', orderId: alice.sequence, cancelled: '0.1' });
  assert.equal(worker.enqueue('alice', 'cancel', cancel).replayed, true);
  assert.deepEqual(worker.balance('alice'), { available: '98.39', orderLocked: '0', positionLocked: '1.6' });
  assert.equal(db.get<{ amount: string }>("SELECT amount FROM exchange_futures_balances WHERE account_id = '@fees'")?.amount, '0.08');
  assert.equal(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM exchange_spot_journal')?.n, 0);
  assert.equal(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM demo_ledger')?.n, 0);
  assert.deepEqual(worker.reconcile(), []);
  db.run("UPDATE exchange_futures_fills SET fee_per_side = '0' WHERE maker_seq = ?", bob.sequence);
  assert.deepEqual(worker.reconcile(), [`Futures fill margin or fee mismatch for ${bob.sequence}/${sue.sequence}`]);
  db.run("UPDATE exchange_futures_fills SET fee_per_side = '0.01' WHERE maker_seq = ?", bob.sequence);
  db.run("UPDATE exchange_futures_orders SET resting = '0.1' WHERE seq = ?", bob.sequence);
  assert.deepEqual(worker.reconcile(), ['Futures ORDER_LOCK mismatch for bob']);
});

test('reserves above a SELL limit and covers rounding for many minimum-sized fills', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const worker = new SandboxFuturesSettlement(db, {
    ...instrument, lotSize: '0.01', maxPrice: '3', leverage: 3, feePercent: '0.01',
  });
  for (const buyer of ['buyer1', 'buyer2', 'buyer3']) {
    worker.issueSandbox(buyer, buyer, '0.02');
    execute(worker, buyer, 'bid', place('BUY', '3', '0.01'));
  }
  worker.issueSandbox('short', 'short', '0.06');
  assert.equal(execute(worker, 'short', 'marketable', place('SELL', '1', '0.03')).result?.reason, 'COMPLETE');
  assert.equal(worker.fills().length, 3);
  assert.ok(worker.fills().every((fill) => fill.price === '3' && fill.marginPerSide === '0.01' && fill.feePerSide === '0.01'));
  assert.deepEqual(worker.balance('short'), { available: '0', orderLocked: '0', positionLocked: '0.03' });
  assert.deepEqual(worker.reconcile(), []);
});

test('a BUY taker opens the long at the maker ask and returns both price-improvement reserves', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const worker = new SandboxFuturesSettlement(db, instrument);
  for (const owner of ['buyer', 'seller']) worker.issueSandbox(owner, owner, '2.01');
  const maker = execute(worker, 'seller', 'offer', place('SELL', '70', '0.1'));
  const taker = execute(worker, 'buyer', 'bid', place('BUY', '95', '0.1'));
  assert.deepEqual(worker.fills().map((fill) => ({ ...fill })), [{
    maker: maker.sequence, taker: taker.sequence, buyer: 'buyer', seller: 'seller',
    quantity: '0.1', price: '70', marginPerSide: '1.4', feePerSide: '0.01',
  }]);
  for (const owner of ['buyer', 'seller']) {
    assert.deepEqual(worker.balance(owner), { available: '0.6', orderLocked: '0', positionLocked: '1.4' });
  }
  assert.deepEqual(worker.reconcile(), []);
});

test('enforces band, lots, exact funds, deterministic replay and self-trade priority', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const worker = new SandboxFuturesSettlement(db, instrument);
  assert.throws(() => new SandboxFuturesSettlement(db, { ...instrument, maxPrice: '110' }), /rules differ/);
  for (const price of ['0.99', '100.01', '50.001']) {
    assert.equal(execute(worker, 'alice', price, place('BUY', price, '0.1')).result?.reason, 'INVALID_ORDER');
  }
  assert.equal(execute(worker, 'alice', 'lot', place('BUY', '50', '0.11')).result?.reason, 'INVALID_ORDER');
  worker.issueSandbox('low', 'low', '2');
  for (const side of ['BUY', 'SELL'] as const) {
    assert.equal(execute(worker, 'low', side, place(side, '1', '0.1')).result?.reason, 'INSUFFICIENT_COLLATERAL');
  }
  worker.issueSandbox('alice', 'alice', '20');
  worker.issueSandbox('alice', 'alice', '20.00');
  assert.throws(() => worker.issueSandbox('alice', 'alice', '21'), /reference conflict/);
  worker.issueSandbox('bob', 'bob', '20');
  const first = execute(worker, 'alice', 'buy', place('BUY', '90', '0.1'));
  assert.deepEqual(worker.enqueue('alice', 'buy', place('BUY', '90.00', '0.10')), first);
  assert.throws(() => worker.enqueue('alice', 'buy', place('BUY', '89', '0.1')), /idempotency conflict/);
  execute(worker, 'bob', 'buy', place('BUY', '90', '0.1'));
  assert.equal(execute(worker, 'alice', 'sell', place('SELL', '90', '0.1')).result?.reason, 'SELF_TRADE_PREVENTED');
  assert.deepEqual(worker.fills(), []);
  assert.deepEqual(worker.balance('alice'), { available: '17.99', orderLocked: '2.01', positionLocked: '0' });
  assert.deepEqual(worker.reconcile(), []);
});

for (const boundary of ['before', 'after'] as const) {
  test(`recovers both legs exactly once after SIGKILL ${boundary} commit`, (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'veltrix-offline-futures-'));
    t.after(() => rmSync(directory, { force: true, recursive: true }));
    const path = join(directory, 'futures.sqlite');
    const sellerOrder = place('SELL', '75', '0.1');
    const initial = openDatabase(path);
    let orderId: string;
    try {
      const worker = new SandboxFuturesSettlement(initial, instrument);
      worker.issueSandbox('buyer', 'buyer', '20');
      worker.issueSandbox('seller', 'seller', '20');
      execute(worker, 'buyer', 'buy', place('BUY', '80', '0.1'));
      orderId = worker.enqueue('seller', 'sell', sellerOrder).sequence;
    } finally {
      initial.close();
    }

    const script = `
      import { writeSync } from 'node:fs';
      import { openDatabase } from ${JSON.stringify(new URL('../src/db/database.ts', import.meta.url).href)};
      import { SandboxFuturesSettlement } from ${JSON.stringify(new URL('../src/exchange/futures-settlement.ts', import.meta.url).href)};
      const [path, boundary, orderId] = process.argv.slice(1);
      const db = openDatabase(path);
      const worker = new SandboxFuturesSettlement(db, ${JSON.stringify(instrument)});
      const crash = () => {
        writeSync(1, boundary);
        process.kill(process.pid, 'SIGKILL');
      };
      if (boundary === 'before') {
        const run = db.run.bind(db);
        db.run = (sql, ...args) => {
          const result = run(sql, ...args);
          if (sql.startsWith('UPDATE exchange_futures_commands SET result') && args[1] === orderId) crash();
          return result;
        };
      }
      if (worker.processNext() !== orderId) throw new Error('Unexpected futures sequence');
      if (boundary === 'after') crash();
    `;
    const child = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '--eval', script, path, boundary, orderId],
      { encoding: 'utf8', timeout: 15_000 });
    assert.ifError(child.error);
    assert.equal(child.signal, 'SIGKILL', child.stderr);
    assert.equal(child.stdout, boundary);

    const restored = openDatabase(path);
    try {
      const worker = new SandboxFuturesSettlement(restored, instrument);
      const receipt = worker.enqueue('seller', 'sell', sellerOrder);
      assert.equal(receipt.sequence, orderId);
      assert.equal(receipt.replayed, true);
      assert.equal(receipt.result?.reason, boundary === 'after' ? 'COMPLETE' : undefined);
      assert.equal(worker.fills().length, boundary === 'after' ? 1 : 0);
      assert.deepEqual(worker.reconcile(), []);
      assert.equal(worker.processNext(), boundary === 'after' ? null : orderId);
      assert.equal(worker.processNext(), null);
      assert.equal(worker.fills().length, 1);
      for (const owner of ['buyer', 'seller']) {
        assert.deepEqual(worker.balance(owner), { available: '18.39', orderLocked: '0', positionLocked: '1.6' });
      }
      assert.deepEqual(worker.reconcile(), []);
      assert.equal(restored.get<{ amount: string }>("SELECT amount FROM exchange_futures_balances WHERE account_id = '@fees'")?.amount, '0.02');
    } finally {
      restored.close();
    }
  });
}
