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

// Eight makers per level: one single fill, one three-maker sweep, one four-maker IOC with a remainder.
function summarize(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = (p: number) => Number(sorted[Math.ceil(sorted.length * p) - 1]!.toFixed(3));
  return { samples: values.length, p50Ms: percentile(0.5), p95Ms: percentile(0.95),
    totalMs: Number(values.reduce((sum, value) => sum + value, 0).toFixed(2)) };
}

const depth = Number(process.argv[2] ?? '1000');
if (!Number.isSafeInteger(depth) || depth < 8 || depth > 10_000 || depth % 8 !== 0) throw new RangeError('Depth must be a multiple of 8 between 8 and 10000');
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
    const levels = depth / 8;
    ledger.issueSandbox('bench:taker', 'taker', 'USDT', String((depth * 3 + 1) * (1000 + levels)));
    const orders = Array.from({ length: depth }, (_, index) => {
      const account = accounts[index % accounts.length]!;
      const price = 1000 + (index % levels);
      const quantity = 1 + (index % 3);
      const { sequence } = queue.enqueue(account, 'maker:' + index, {
        kind: 'place', symbol, side: 'SELL', limitPrice: String(price), quantity: String(quantity), tif: 'POST_ONLY',
      });
      assert.equal(worker.processNext(), sequence);
      return { id: sequence, index, price, quantity };
    }).sort((a, b) => a.price - b.price || a.index - b.index);
    const samples = { single: [] as number[], sweep: [] as number[], partial: [] as number[] };
    const expectedTrades: { maker: string; taker: string; price: string; quantity: string }[] = [];
    let command = 0;
    for (let offset = 0; offset < orders.length; offset += 8) {
      const level = orders.slice(offset, offset + 8);
      for (const [kind, group] of [
        ['single', level.slice(0, 1)], ['sweep', level.slice(1, 4)], ['partial', level.slice(4)],
      ] as const) {
        const price = String(group[0]!.price);
        assert.ok(group.every(order => String(order.price) === price));
        const filled = group.reduce((sum, order) => sum + order.quantity, 0);
        const cancelled = kind === 'partial' ? 1 : 0;
        if (command % 10 === 0) assert.equal(worker.snapshot().asks[0]?.price, price);
        const { sequence } = queue.enqueue('taker', String(command++), {
          kind: 'place', symbol, side: 'BUY', limitPrice: price, quantity: String(filled + cancelled), tif: 'IOC',
        });
        const start = performance.now();
        const processed = worker.processNext();
        samples[kind].push(performance.now() - start);
        assert.equal(processed, sequence);
        assert.deepEqual(queue.get('taker', sequence)?.result, {
          orderId: sequence, filled: String(filled), cancelled: String(cancelled), resting: '0',
          reason: cancelled ? 'IOC_REMAINDER' : 'COMPLETE',
        });
        for (const order of group) expectedTrades.push({ maker: order.id, taker: sequence, price, quantity: String(order.quantity) });
      }
    }
    const trades = db.all<{ maker: string; taker: string; price: string; quantity: string }>(
      'SELECT CAST(maker_seq AS TEXT) AS maker, CAST(taker_seq AS TEXT) AS taker, price, quantity FROM exchange_spot_trades ORDER BY id',
    );
    assert.deepEqual(trades.map(trade => ({ ...trade })), expectedTrades);
    assert.deepEqual(worker.snapshot().asks, []);
    assert.deepEqual(ledger.reconcile(), []);
    assert.deepEqual(checkIntegrity(db, Date.now, true).violations, []);
    console.log(JSON.stringify({ node: process.version, sqlite: db.get<{ version: string }>('SELECT sqlite_version() AS version')!.version,
      orders: depth, levels, committedTrades: trades.length, commands: command,
      all: summarize([...samples.single, ...samples.sweep, ...samples.partial]),
      single: summarize(samples.single), sweep: summarize(samples.sweep), partial: summarize(samples.partial) }));
  } finally {
    db.close();
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
