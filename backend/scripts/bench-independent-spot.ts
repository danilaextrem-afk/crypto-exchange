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
const profile = process.argv[3] ?? 'single';
if (profile !== 'single' && profile !== 'mixed') throw new RangeError('Profile must be single or mixed');
const bounded = profile === 'mixed';
const directory = mkdtempSync(join(tmpdir(), 'veltrix-spot-benchmark-'));
try {
  const db = openDatabase(join(directory, 'spot.sqlite'));
  try {
    const symbol = 'BTCUSDT';
    const queue = new SpotCommandQueue(db);
    const ledger = new SpotLedger(db);
    const worker = new SpotSettlement(db, { symbol, base: 'BTC', quote: 'USDT', tickSize: '1', quantityStep: '1', minNotional: '1' });
    const highestPrice = profile === 'mixed' ? 5 : 1;
    const makers: { sequence: string; price: number }[] = [];
    const levels = new Map<number, number>();
    ledger.issueSandbox('bench:taker', 'taker', 'USDT', String(depth * highestPrice));
    for (let index = 0; index < depth; index += 1) {
      // Split depth across maker accounts without disabling the actual admission policy.
      const maker = `maker:${Math.floor(index / SPOT_MAX_OPEN_ORDERS_PER_ACCOUNT)}`;
      if (index % SPOT_MAX_OPEN_ORDERS_PER_ACCOUNT === 0) {
        ledger.issueSandbox('bench:' + maker, maker, 'BTC', String(Math.min(SPOT_MAX_OPEN_ORDERS_PER_ACCOUNT, depth - index)));
      }
      const price = profile === 'mixed' ? 1 + (index % highestPrice) : 1;
      const receipt = queue.enqueue(maker, String(index), { kind: 'place', symbol, side: 'SELL', limitPrice: String(price), quantity: '1', tif: 'POST_ONLY' }, bounded);
      assert.equal(worker.processNext(), receipt.sequence);
      makers.push({ sequence: receipt.sequence, price });
      levels.set(price, (levels.get(price) ?? 0) + 1);
    }
    assert.deepEqual(worker.snapshot().asks, [...levels].sort(([a], [b]) => a - b).map(([price, quantity]) => ({ price: String(price), quantity: String(quantity) })));
    const samples: number[] = [];
    const started = performance.now();
    for (let index = 0; index < depth; index += 1) {
      const commandStart = performance.now();
      queue.enqueue('taker', String(index), { kind: 'place', symbol, side: 'BUY', limitPrice: String(highestPrice), quantity: '1', tif: 'IOC' }, bounded);
      worker.processNext();
      samples.push(performance.now() - commandStart);
    }
    const elapsed = performance.now() - started;
    samples.sort((a, b) => a - b);
    const percentile = (fraction: number) => Number(samples[Math.ceil(samples.length * fraction) - 1]!.toFixed(2));
    assert.deepEqual(worker.snapshot().asks, []);
    assert.equal(db.get<{ count: number }>('SELECT COUNT(*) AS count FROM exchange_spot_trades')?.count, depth);
    const actual = db.all<{ sequence: string; price: string }>('SELECT CAST(maker_seq AS TEXT) AS sequence, price FROM exchange_spot_trades ORDER BY id');
    assert.deepEqual(actual.map(row => [row.sequence, row.price]), makers.sort((a,b) => a.price - b.price).map(row => [row.sequence, String(row.price)]), 'price-time priority');
    assert.deepEqual(ledger.reconcile(), []);
    console.log(JSON.stringify({
      node: process.version, instrument: symbol, profile, boundedAdmission: bounded, initialOrders: depth, makerAccounts: Math.ceil(depth / SPOT_MAX_OPEN_ORDERS_PER_ACCOUNT), committedTrades: depth,
      elapsedMs: Math.round(elapsed), commandsPerSecond: Math.round(1000 * depth / elapsed),
      p50Ms: percentile(0.5), p95Ms: percentile(0.95), p99Ms: percentile(0.99),
    }));
  } finally {
    db.close();
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
