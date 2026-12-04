import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { openDatabase } from '../src/db/database.ts';
import { SpotCommandQueue } from '../src/exchange/spot-command-queue.ts';
import { SpotLedger } from '../src/exchange/spot-ledger.ts';
import { SpotSettlement, SPOT_MAX_OPEN_ORDERS_PER_ACCOUNT } from '../src/exchange/spot-settlement.ts';

const depth = Number(process.argv[2] ?? '1000');
const rounds = Number(process.argv[3] ?? '100');
if (!Number.isSafeInteger(depth) || depth < 10 || depth > 5000 || !Number.isSafeInteger(rounds) || rounds < 1 || rounds > 1000) {
  throw new RangeError('Depth must be 10–5000, rounds 1–1000');
}
const dir = mkdtempSync(join(tmpdir(), 'veltrix-book-benchmark-'));
const db = openDatabase(join(dir, 'books.sqlite'));
try {
  const queue = new SpotCommandQueue(db);
  const ledger = new SpotLedger(db);
  const workers = ['BTC', 'ETH'].map(base => new SpotSettlement(db, { base, quote: 'USDT', symbol: base + 'USDT', tickSize: '1', quantityStep: '1', minNotional: '1' }, () => 1000));
  const expected = workers.map(worker => {
    const { symbol, base } = worker.market();
    const levels = { BUY: new Map<number, number>(), SELL: new Map<number, number>() };
    for (let i = 0; i < depth; i++) {
      const account = `${symbol}:maker:${Math.floor(i / SPOT_MAX_OPEN_ORDERS_PER_ACCOUNT)}`;
      if (i % SPOT_MAX_OPEN_ORDERS_PER_ACCOUNT === 0) {
        ledger.issueSandbox(account + ':base', account, base, String(2 * SPOT_MAX_OPEN_ORDERS_PER_ACCOUNT));
        ledger.issueSandbox(account + ':quote', account, 'USDT', String(10 * SPOT_MAX_OPEN_ORDERS_PER_ACCOUNT));
      }
      const side = i % 2 ? 'BUY' : 'SELL';
      const price = (side === 'BUY' ? 1 : 10) + i % 5;
      const qty = 1 + i % 3 % 2;
      const receipt = queue.enqueue(account, String(i), { kind: 'place', symbol, side, limitPrice: String(price), quantity: String(qty), tif: 'POST_ONLY' }, true);
      assert.equal(worker.processNext(), receipt.sequence);
      assert.match(JSON.stringify(queue.get(account, receipt.sequence)?.result), /RESTING/);
      levels[side].set(price, (levels[side].get(price) ?? 0) + qty);
    }
    const sorted = (side: 'BUY' | 'SELL') => [...levels[side]].sort(([a], [b]) => side === 'BUY' ? b - a : a - b).map(([price, quantity]) => ({ price: String(price), quantity: String(quantity) }));
    return { symbol, sequence: String(depth), bids: sorted('BUY'), asks: sorted('SELL'), serverTime: 1000 };
  });
  const samples: number[] = [];
  const start = performance.now();
  for (let i = 0; i < rounds; i++) for (let j = 0; j < workers.length; j++) {
    const at = performance.now();
    const snapshot = workers[j]!.snapshot();
    samples.push(performance.now() - at);
    assert.deepEqual(snapshot, expected[j]);
  }
  const duration = performance.now() - start;
  samples.sort((a,b) => a-b);
  const percentile = (p: number) => Number(samples[Math.ceil(samples.length * p) - 1]!.toFixed(3));
  assert.deepEqual(ledger.reconcile(), []);
  console.log(JSON.stringify({ node: process.version, markets: workers.length, ordersPerMarket: depth, snapshots: samples.length, elapsedMs: Math.round(duration), p50Ms: percentile(0.5), p95Ms: percentile(0.95), p99Ms: percentile(0.99) }));
} finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
