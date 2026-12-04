import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDatabase } from '../src/db/database.ts';
import { SpotCommandQueue, type SpotCommand } from '../src/exchange/spot-command-queue.ts';
import { SpotLedger } from '../src/exchange/spot-ledger.ts';
import { SPOT_MAX_OPEN_ORDERS_PER_ACCOUNT, SpotSettlement } from '../src/exchange/spot-settlement.ts';

const market = { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', tickSize: '0.01', quantityStep: '0.001', minNotional: '1' };
const sell = { kind: 'place', symbol: market.symbol, side: 'SELL', limitPrice: '10', quantity: '2', tif: 'GTC' } as const;
const limit = SPOT_MAX_OPEN_ORDERS_PER_ACCOUNT;

test('open order cap is enforced atomically across backlog, restart and instruments without blocking cancellation or non-resting orders', () => {
  const directory = mkdtempSync(join(tmpdir(), 'veltrix-open-cap-'));
  const path = join(directory, 'spot.sqlite');
  let db = openDatabase(path);
  try {
    let ledger = new SpotLedger(db);
    let queue = new SpotCommandQueue(db);
    let worker = new SpotSettlement(db, market, () => 1000);
    ledger.issueSandbox('alice:BTC', 'alice', 'BTC', String(3 * limit));
    ledger.issueSandbox('alice:ETH', 'alice', 'ETH', '10');
    ledger.issueSandbox('bob:USDT', 'bob', 'USDT', '100');

    const ids = Array.from({ length: limit }, (_, i) => queue.enqueue('alice', 'order:' + i, sell).sequence);
    const overflow = queue.enqueue('alice', 'overflow', sell);
    for (const id of ids) assert.equal(worker.processNext(), id);
    assert.equal(queue.get('alice', overflow.sequence)?.state, 'PENDING');

    db.close();
    db = openDatabase(path);
    ledger = new SpotLedger(db);
    queue = new SpotCommandQueue(db);
    worker = new SpotSettlement(db, market, () => 1000);
    const count = (account: string) => db.get<{ count: number }>(
      "SELECT COUNT(*) AS count FROM exchange_spot_orders WHERE account_id = ? AND resting <> '0'", account,
    )!.count;
    const locked = () => ledger.balance({ accountId: 'alice', bucket: 'LOCKED' }, 'BTC');
    const available = () => ledger.balance({ accountId: 'alice', bucket: 'AVAILABLE' }, 'BTC');
    const submit = (account: string, key: string, command: SpotCommand, engine = worker) => {
      const queued = queue.enqueue(account, key, command);
      assert.equal(engine.processNext(), queued.sequence);
      return queue.get(account, queued.sequence)!.result;
    };
    assert.equal(count('alice'), limit);
    assert.equal(locked(), String(2 * limit));
    const before = worker.snapshot();
    assert.equal(worker.processNext(), overflow.sequence);
    assert.deepEqual(queue.get('alice', overflow.sequence)?.result, { reason: 'OPEN_ORDER_LIMIT_REACHED' });
    assert.deepEqual(submit('alice', 'post-overflow', { ...sell, tif: 'POST_ONLY' }), { reason: 'OPEN_ORDER_LIMIT_REACHED' });
    const second = new SpotSettlement(db, { ...market, symbol: 'ETHUSDT', base: 'ETH' }, () => 1000);
    assert.deepEqual(submit('alice', 'other-symbol', { ...sell, symbol: 'ETHUSDT' }, second), { reason: 'OPEN_ORDER_LIMIT_REACHED' });
    assert.deepEqual(worker.snapshot(), before);
    assert.equal(available(), String(limit));
    assert.equal(locked(), String(2 * limit));
    assert.equal(count('alice'), limit);

    // Partial execution must not free the occupied slot.
    assert.match(JSON.stringify(submit('bob', 'partial', { ...sell, side: 'BUY', quantity: '1', tif: 'IOC' })), /"filled":"1"/);
    assert.equal(count('alice'), limit);
    assert.deepEqual(submit('alice', 'after-partial', sell), { reason: 'OPEN_ORDER_LIMIT_REACHED' });

    // A different account has its own allowance. IOC/FOK may still consume its liquidity.
    assert.match(JSON.stringify(submit('bob', 'bid', { ...sell, side: 'BUY', limitPrice: '9' })), /RESTING/);
    assert.equal(count('bob'), 1);
    for (const tif of ['IOC', 'FOK'] as const) {
      assert.match(JSON.stringify(submit('alice', tif, { ...sell, quantity: '1', limitPrice: '9', tif })), /"filled":"1"/);
      assert.equal(count('alice'), limit);
    }
    assert.equal(count('bob'), 0);

    assert.match(JSON.stringify(submit('alice', 'cancel', { kind: 'cancel', symbol: market.symbol, orderId: ids[0]! })), /CANCELLED/);
    assert.equal(count('alice'), limit - 1);
    assert.match(JSON.stringify(submit('alice', 'replacement', sell)), /RESTING/);
    assert.equal(count('alice'), limit);
    const replay = queue.enqueue('alice', 'overflow', sell);
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.result, { reason: 'OPEN_ORDER_LIMIT_REACHED' });
    assert.deepEqual(ledger.reconcile(), []);

    const plan = db.all("EXPLAIN QUERY PLAN SELECT 1 FROM exchange_spot_orders WHERE account_id = ? AND resting <> '0' LIMIT 1 OFFSET ?", 'alice', limit - 1);
    assert.match(JSON.stringify(plan), /exchange_spot_orders_open_account/);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
