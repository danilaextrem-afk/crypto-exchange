import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDatabase } from '../src/db/database.ts';
import { SpotCommandQueue } from '../src/exchange/spot-command-queue.ts';
import type { SpotCommand } from '../src/exchange/spot-command-queue.ts';

const order = { kind: 'place', side: 'BUY', symbol: 'BTCUSDT', quantity: '0.1', limitPrice: '100', tif: 'GTC' } as const;

test('file-backed financial database uses FULL synchronization after every reopen', () => {
  const directory = mkdtempSync(join(tmpdir(), 'veltrix-durable-'));
  const path = join(directory, 'spot.sqlite');
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const db = openDatabase(path);
      try {
        assert.equal(db.get<{ synchronous: number }>('PRAGMA synchronous')?.synchronous, 2);
        assert.equal(db.get<{ journal_mode: string }>('PRAGMA journal_mode')?.journal_mode, 'wal');
        const queue = new SpotCommandQueue(db);
        assert.equal(queue.enqueue('alice', 'durable', order).replayed, attempt === 1);
      } finally { db.close(); }
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('malformed runtime envelopes never occupy a queue slot or idempotency key', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const queue = new SpotCommandQueue(db);
  for (const [account, key] of [['', 'key'], ['@sandbox', 'key'], [' alice', 'key'], ['alice', ''], ['alice', 'x'.repeat(129)], ['alice', 'a\u0000b']] as const) {
    assert.throws(() => queue.enqueue(account, key, order), RangeError);
  }
  const invalid: unknown[] = [
    null, { ...order, kind: 'unknown' }, { ...order, symbol: 'btc/usdt' },
    { ...order, symbol: 'A'.repeat(25) }, { ...order, side: 'bad' },
    { ...order, tif: 'bad' }, { ...order, quantity: 0.1 },
    { ...order, limitPrice: '1'.repeat(49) },
    { kind: 'cancel', symbol: order.symbol, orderId: 9007199254740992 },
  ];
  for (const command of invalid) {
    assert.throws(() => queue.enqueue('alice', 'key', command as SpotCommand), RangeError);
  }
  assert.deepEqual(db.all('SELECT seq FROM exchange_spot_commands'), []);
  assert.equal(queue.enqueue('alice', 'key', order).state, 'PENDING');
  assert.equal(queue.enqueue('alice', 'key', order).replayed, true);
  assert.equal(queue.processNext(order.symbol, () => ({ result: { status: 'OK' }, events: [] })), '1');
  assert.equal(queue.processNext(order.symbol, () => assert.fail()), null);
});
