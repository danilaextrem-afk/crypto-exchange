import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { openDatabase } from '../src/db/database.ts';
import { SpotCommandQueue } from '../src/exchange/spot-command-queue.ts';
import { SpotLedger } from '../src/exchange/spot-ledger.ts';
import { SpotSettlement } from '../src/exchange/spot-settlement.ts';
import { checkIntegrity } from '../src/ops/integrity.ts';

// Reuses the mixed maker/taker fixture from #47. Each invocation uses a fresh file.
function summarize(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = (p: number) => Number(sorted[Math.ceil(sorted.length * p) - 1]!.toFixed(3));
  return { samples: values.length, p50Ms: percentile(0.5), p95Ms: percentile(0.95),
    totalMs: Number(values.reduce((sum, value) => sum + value, 0).toFixed(2)) };
}

const depth = Number(process.argv[2] ?? '1000');
if (!Number.isSafeInteger(depth) || depth < 8 || depth > 10_000) throw new RangeError('Depth must be between 8 and 10000');
const directory = mkdtempSync(join(tmpdir(), 'veltrix-mixed-book-'));
try {
  const db = openDatabase(join(directory, 'spot.sqlite'));
  try {
    const symbol = 'BTCUSDT';
    const queue = new SpotCommandQueue(db);
    const ledger = new SpotLedger(db);
    const worker = new SpotSettlement(db, { symbol, base: 'BTC', quote: 'USDT', tickSize: '1', quantityStep: '1', minNotional: '1' });
    const accounts = Array.from({ length: 5 }, (_, i) => 'maker-' + i);
    for (const account of accounts) ledger.issueSandbox('bench:' + account, account, 'BTC', String(depth * 3));
    ledger.issueSandbox('bench:taker', 'taker', 'USDT', String(depth * 3 * 1007));
    const orders = Array.from({ length: depth }, (_, index) => {
      const account = accounts[index % accounts.length]!;
      const price = 1000 + (index * 5 % 8);
      const quantity = 1 + (index % 3);
      const { sequence } = queue.enqueue(account, 'maker:' + index, {
        kind: 'place', symbol, side: 'SELL', limitPrice: String(price), quantity: String(quantity), tif: 'POST_ONLY',
      });
      assert.equal(worker.processNext(), sequence);
      return { id: sequence, index, price, quantity };
    }).sort((a, b) => a.price - b.price || a.index - b.index);
    const enqueue: number[] = [];
    const settlement: number[] = [];
    const snapshot: number[] = [];
    for (const [index, order] of orders.entries()) {
      // Sample across the drain, before the command, outside both command timers.
      if (index % 10 === 0) {
        const start = performance.now();
        const book = worker.snapshot();
        snapshot.push(performance.now() - start);
        assert.equal(book.asks[0]?.price, String(order.price));
      }
      const commandStart = performance.now();
      const { sequence } = queue.enqueue('taker', 'take:' + order.index, {
        kind: 'place', symbol, side: 'BUY', limitPrice: '1007', quantity: String(order.quantity), tif: 'IOC',
      });
      const queued = performance.now();
      const processed = worker.processNext();
      const settled = performance.now();
      enqueue.push(queued - commandStart);
      settlement.push(settled - queued);
      assert.equal(processed, sequence);
    }
    const trades = db.all<{ maker: string; price: string; quantity: string }>(
      'SELECT CAST(maker_seq AS TEXT) AS maker, price, quantity FROM exchange_spot_trades ORDER BY id',
    );
    assert.deepEqual(trades.map(trade => ({ ...trade })), orders.map(order => ({ maker: order.id, price: String(order.price), quantity: String(order.quantity) })));
    assert.deepEqual(worker.snapshot().asks, []);
    assert.deepEqual(ledger.reconcile(), []);
    assert.deepEqual(checkIntegrity(db, Date.now, true).violations, []);
    console.log(JSON.stringify({ node: process.version, sqlite: db.get<{ version: string }>('SELECT sqlite_version() AS version')!.version,
      orders: depth, prices: 8, accounts: accounts.length, committedTrades: trades.length,
      durableEnqueue: summarize(enqueue), matchingAndSettlement: summarize(settlement), snapshot: summarize(snapshot) }));
  } finally {
    db.close();
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
