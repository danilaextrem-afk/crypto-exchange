import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDatabase } from '../src/db/database.ts';
import { SpotCommandQueue } from '../src/exchange/spot-command-queue.ts';
import { SPOT_FEE_ACCOUNT } from '../src/exchange/spot-fees.ts';
import { SpotLedger } from '../src/exchange/spot-ledger.ts';
import { SpotSettlement } from '../src/exchange/spot-settlement.ts';
import { backupDatabase } from '../src/ops/backup.ts';
import { checkIntegrity } from '../src/ops/integrity.ts';

const market = { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', tickSize: '0.01', quantityStep: '0.001', minNotional: '1' };
const order = (side: 'SELL' | 'BUY', quantity: string, limitPrice: string) =>
  ({ kind: 'place', symbol: market.symbol, side, quantity, limitPrice, tif: 'GTC' } as const);

test('restored Spot settles a queued taker against two same-price makers in original time priority', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'veltrix-spot-fifo-restore-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const original = join(dir, 'original.sqlite');
  const restored = join(dir, 'restored.sqlite');
  const now = () => 1900000000000;
  const firstSell = order('SELL', '0.6', '10');
  const secondSell = order('SELL', '0.4', '10');
  const partialBuy = order('BUY', '0.2', '12');
  const queuedBuy = order('BUY', '0.5', '12');
  const open = (path: string) => {
    const db = openDatabase(path);
    const queue = new SpotCommandQueue(db);
    const ledger = new SpotLedger(db);
    const worker = new SpotSettlement(db, market, now);
    const balance = (accountId: string, bucket: 'AVAILABLE' | 'LOCKED', asset: string) => ledger.balance({ accountId, bucket }, asset);
    const trades = () => db.all<{
      maker: string; taker: string; price: string; quantity: string; makerFee: string; takerFee: string;
    }>('SELECT CAST(maker_seq AS TEXT) AS maker, CAST(taker_seq AS TEXT) AS taker, price, quantity, maker_fee AS makerFee, taker_fee AS takerFee FROM exchange_spot_trades WHERE symbol = ? ORDER BY id', market.symbol).map((row) => ({ ...row }));
    return { db, queue, ledger, worker, balance, trades };
  };

  let current = open(original);
  let first: string, second: string, initialTaker: string, queued: string, cursor: string;
  try {
    current.ledger.issueSandbox('first:BTC', 'first', 'BTC', '1');
    current.ledger.issueSandbox('second:BTC', 'second', 'BTC', '1');
    current.ledger.issueSandbox('buyer:USDT', 'buyer', 'USDT', '20');
    const settle = (owner: string, key: string, command: ReturnType<typeof order>) => {
      const queuedCommand = current.queue.enqueue(owner, key, command);
      assert.equal(current.worker.processNext(), queuedCommand.sequence);
      return queuedCommand.sequence;
    };
    first = settle('first', 'first-sell', firstSell);
    second = settle('second', 'second-sell', secondSell);
    initialTaker = settle('buyer', 'initial-buy', partialBuy);
    queued = current.queue.enqueue('buyer', 'queued-buy', queuedBuy).sequence;
    const before = current.worker.snapshot();
    assert.deepEqual(before.asks, [{ price: '10', quantity: '0.8' }]);
    cursor = before.sequence;
    assert.deepEqual(current.trades(), [
      { maker: first, taker: initialTaker, price: '10', quantity: '0.2', makerFee: '0.002', takerFee: '0.0004' },
    ]);
    const snapshot = await backupDatabase(original, join(dir, 'backups'));
    assert.equal(snapshot.integrity, 'ok');
    copyFileSync(snapshot.file, restored);
  } finally {
    current.db.close();
  }

  current = open(restored);
  try {
    const pending = current.queue.enqueue('buyer', 'queued-buy', queuedBuy);
    assert.deepEqual(pending, { sequence: queued, state: 'PENDING', result: null, replayed: true });
    assert.equal(current.worker.snapshot().sequence, cursor);
    assert.equal(current.trades().length, 1);
    assert.equal(current.balance('first', 'LOCKED', 'BTC'), '0.4');
    assert.equal(current.balance('second', 'LOCKED', 'BTC'), '0.4');
    assert.equal(current.balance('buyer', 'AVAILABLE', 'USDT'), '18');
    assert.equal(current.worker.processNext(), queued);
  } finally {
    current.db.close();
  }

  current = open(restored);
  try {
    assert.deepEqual(current.queue.enqueue('buyer', 'queued-buy', queuedBuy), {
      sequence: queued, state: 'PROCESSED', replayed: true,
      result: { orderId: queued, filled: '0.5', resting: '0', cancelled: '0', reason: 'COMPLETE' },
    });
    assert.equal(current.worker.processNext(), null);
    assert.deepEqual(current.trades(), [
      { maker: first, taker: initialTaker, price: '10', quantity: '0.2', makerFee: '0.002', takerFee: '0.0004' },
      { maker: first, taker: queued, price: '10', quantity: '0.4', makerFee: '0.004', takerFee: '0.0008' },
      { maker: second, taker: queued, price: '10', quantity: '0.1', makerFee: '0.001', takerFee: '0.0002' },
    ]);
    assert.deepEqual(current.worker.snapshot().asks, [{ price: '10', quantity: '0.3' }]);
    assert.deepEqual(current.queue.readEvents(market.symbol, cursor).map(({ payload }) => payload && typeof payload === 'object' && !Array.isArray(payload) ? payload.kind : undefined), ['trade', 'trade', 'book']);
    assert.equal(current.balance('first', 'AVAILABLE', 'BTC'), '0.4');
    assert.equal(current.balance('first', 'LOCKED', 'BTC'), '0');
    assert.equal(current.balance('first', 'AVAILABLE', 'USDT'), '5.994');
    assert.equal(current.balance('second', 'AVAILABLE', 'BTC'), '0.6');
    assert.equal(current.balance('second', 'LOCKED', 'BTC'), '0.3');
    assert.equal(current.balance('second', 'AVAILABLE', 'USDT'), '0.999');
    assert.equal(current.balance('buyer', 'AVAILABLE', 'USDT'), '13');
    assert.equal(current.balance('buyer', 'LOCKED', 'USDT'), '0');
    assert.equal(current.balance('buyer', 'AVAILABLE', 'BTC'), '0.6986');
    assert.equal(current.balance(SPOT_FEE_ACCOUNT, 'AVAILABLE', 'BTC'), '0.0014');
    assert.equal(current.balance(SPOT_FEE_ACCOUNT, 'AVAILABLE', 'USDT'), '0.007');
    assert.deepEqual(current.ledger.reconcile(), []);
    assert.deepEqual(checkIntegrity(current.db, now, true).violations, []);
  } finally {
    current.db.close();
  }
});
