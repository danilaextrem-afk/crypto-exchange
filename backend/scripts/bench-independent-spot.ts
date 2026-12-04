import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { openDatabase } from '../src/db/database.ts';
import { SpotCommandQueue } from '../src/exchange/spot-command-queue.ts';
import { SpotLedger } from '../src/exchange/spot-ledger.ts';
import { SPOT_MAX_OPEN_ORDERS_PER_ACCOUNT, SpotSettlement } from '../src/exchange/spot-settlement.ts';

const depth = Number(process.argv[2] ?? '1000');
if (!Number.isSafeInteger(depth) || depth < 1 || depth > 10_000) throw new RangeError('Depth must be between 1 and 10000');
const directory = mkdtempSync(join(tmpdir(), 'veltrix-spot-benchmark-'));
try {
  const db = openDatabase(join(directory, 'spot.sqlite'));
  try {
    const symbol = 'BTCUSDT';
    const queue = new SpotCommandQueue(db);
    const ledger = new SpotLedger(db);
    const worker = new SpotSettlement(db, { symbol, base: 'BTC', quote: 'USDT', tickSize: '1', quantityStep: '1', minNotional: '1' });
    ledger.issueSandbox('bench:taker', 'taker', 'USDT', String(depth));
    for (let index = 0; index < depth; index += 1) {
      // Split depth across maker accounts without disabling the actual admission policy.
      const maker = `maker:${Math.floor(index / SPOT_MAX_OPEN_ORDERS_PER_ACCOUNT)}`;
      if (index % SPOT_MAX_OPEN_ORDERS_PER_ACCOUNT === 0) {
        ledger.issueSandbox('bench:' + maker, maker, 'BTC', String(Math.min(SPOT_MAX_OPEN_ORDERS_PER_ACCOUNT, depth - index)));
      }
      queue.enqueue(maker, String(index), { kind: 'place', symbol, side: 'SELL', limitPrice: '1', quantity: '1', tif: 'POST_ONLY' });
      worker.processNext();
    }
    assert.deepEqual(worker.snapshot().asks, [{ price: '1', quantity: String(depth) }]);
    const samples: number[] = [];
    const started = performance.now();
    for (let index = 0; index < depth; index += 1) {
      const commandStart = performance.now();
      queue.enqueue('taker', String(index), { kind: 'place', symbol, side: 'BUY', limitPrice: '1', quantity: '1', tif: 'IOC' });
      worker.processNext();
      samples.push(performance.now() - commandStart);
    }
    const elapsed = performance.now() - started;
    samples.sort((a, b) => a - b);
    const percentile = (fraction: number) => Number(samples[Math.ceil(samples.length * fraction) - 1]!.toFixed(2));
    assert.deepEqual(worker.snapshot().asks, []);
    assert.equal(db.get<{ count: number }>('SELECT COUNT(*) AS count FROM exchange_spot_trades')?.count, depth);
    assert.deepEqual(ledger.reconcile(), []);
    console.log(JSON.stringify({
      node: process.version, instrument: symbol, initialOrders: depth, makerAccounts: Math.ceil(depth / SPOT_MAX_OPEN_ORDERS_PER_ACCOUNT), committedTrades: depth,
      elapsedMs: Math.round(elapsed), commandsPerSecond: Math.round(1000 * depth / elapsed),
      p50Ms: percentile(0.5), p95Ms: percentile(0.95), p99Ms: percentile(0.99),
    }));
  } finally {
    db.close();
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
