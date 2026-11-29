import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDatabase } from '../src/db/database.ts';
import { SpotCommandConflict, SpotCommandQueue } from '../src/exchange/spot-command-queue.ts';

const order = { kind: 'place', side: 'BUY', symbol: 'BTCUSDT', quantity: '0.1', limitPrice: '100', tif: 'GTC' } as const;

test('spot queue survives reopening and scopes replay to account and command', () => {
  const directory = mkdtempSync(join(tmpdir(), 'veltrix-spot-'));
  const path = join(directory, 'spot.sqlite');
  let db = openDatabase(path);
  try {
    const first = new SpotCommandQueue(db);
    const accepted = first.enqueue('alice', 'key', order);
    assert.equal(accepted.state, 'PENDING');
    assert.throws(() => first.enqueue('alice', 'key', { ...order, quantity: '1' }), SpotCommandConflict);
    const other = first.enqueue('bob', 'key', order);
    db.close();
    db = openDatabase(path);
    const queue = new SpotCommandQueue(db);
    assert.deepEqual(queue.enqueue('alice', 'key', order), { ...accepted, replayed: true });
    assert.equal(queue.processNext(order.symbol, (_, account) => {
      assert.equal(account, 'alice');
      return { result: { status: 'RESTING' }, events: [{ kind: 'book' }, { kind: 'status' }] };
    }), accepted.sequence);
    assert.equal(queue.processNext(order.symbol, (_, account) => {
      assert.equal(account, 'bob');
      return { result: null, events: [{ kind: 'book' }] };
    }), other.sequence);
    assert.equal(queue.processNext(order.symbol, () => assert.fail()), null);
    assert.deepEqual(queue.enqueue('alice', 'key', order).result, { status: 'RESTING' });
    assert.equal(queue.enqueue('bob', 'key', order).state, 'PROCESSED');
    assert.deepEqual(queue.readEvents(order.symbol, '1', 1), [{ sequence: '2', payload: { kind: 'status' } }]);
    assert.deepEqual(queue.readEvents(order.symbol, '2'), [{ sequence: '3', payload: { kind: 'book' } }]);
    assert.deepEqual(queue.readEvents('ETHUSDT', '0'), []);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('failed processing rolls back business writes, retained outcome and outbox', () => {
  const db = openDatabase(':memory:');
  try {
    const queue = new SpotCommandQueue(db);
    db.exec('CREATE TABLE settlement_fixture (value INTEGER NOT NULL)');
    queue.enqueue('alice', 'one', order);
    assert.throws(() => queue.processNext(order.symbol, () => {
      db.run('INSERT INTO settlement_fixture VALUES (1)');
      throw new Error('settlement failed');
    }), /settlement failed/);
    assert.deepEqual(db.all('SELECT value FROM settlement_fixture'), []);
    assert.deepEqual(queue.readEvents(order.symbol, '0'), []);
    assert.equal(queue.enqueue('alice', 'one', order).state, 'PENDING');
    queue.processNext(order.symbol, () => ({ result: 'done', events: ['settled'] }));
    assert.deepEqual(queue.readEvents(order.symbol, '0'), [{ sequence: '1', payload: 'settled' }]);
    assert.throws(() => queue.readEvents(order.symbol, '9223372036854775808'), RangeError);
  } finally {
    db.close();
  }
});
