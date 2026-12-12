/** Two active markets sharing quote collateral. One IOC and one replacement per turn. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { openDatabase } from '../src/db/database.ts';
import { SpotCommandQueue, type SpotCommand } from '../src/exchange/spot-command-queue.ts';
import { SpotLedger } from '../src/exchange/spot-ledger.ts';
import { SPOT_MAX_OPEN_ORDERS_PER_ACCOUNT, SpotSettlement } from '../src/exchange/spot-settlement.ts';
import { checkIntegrity } from '../src/ops/integrity.ts';

const depth = Number(process.argv[2] ?? 500);
const turns = Number(process.argv[3] ?? 2000);
const levels = Number(process.argv[4] ?? 5);
if (!Number.isSafeInteger(depth) || depth < 1 || depth > 5000 ||
    !Number.isSafeInteger(turns) || turns < 2 || turns > 100_000 ||
    !Number.isSafeInteger(levels) || levels < 1 || levels > depth) throw new RangeError('Invalid depth, turns or levels');
const dir = mkdtempSync(join(tmpdir(), 'spot-rotation-'));
const db = openDatabase(join(dir, 'book.sqlite'));
try {
  const ledger = new SpotLedger(db);
  const queue = new SpotCommandQueue(db);
  const markets = ['BTC', 'ETH'].map(base => {
    const symbol = base + 'USDT';
    const worker = new SpotSettlement(db, { symbol, base, quote: 'USDT', tickSize: '1', quantityStep: '1', minNotional: '1' });
    return { worker, symbol, base, makers: [] as { account: string; id: string; price: number }[] };
  });
  const samples: number[] = [];
  let key = 0;
  function submit(worker: SpotSettlement, owner: string, order: SpotCommand, timed: boolean) {
    const token = String(++key);
    const start = performance.now();
    const receipt = queue.enqueue(owner, token, order, true);
    const done = worker.processNext();
    if (timed) samples.push(performance.now() - start);
    assert.equal(done, receipt.sequence);
    return receipt.sequence;
  }
  ledger.issueSandbox('usdt', 'taker', 'USDT', String(turns * levels));
  for (const { worker, symbol, base, makers } of markets) {
    for (let i = 0; i < depth; i++) {
      const account = base + Math.floor(i / SPOT_MAX_OPEN_ORDERS_PER_ACCOUNT);
      if (i % SPOT_MAX_OPEN_ORDERS_PER_ACCOUNT === 0) {
        ledger.issueSandbox('seed' + account, account, base, String(turns + SPOT_MAX_OPEN_ORDERS_PER_ACCOUNT));
      }
      const price = i % levels + 1;
      const id = submit(worker, account, { kind: 'place', side: 'SELL', symbol, quantity: '1',
        limitPrice: String(price), tif: 'POST_ONLY' }, false);
      makers.push({ account, id, price });
    }
    makers.sort((a, b) => a.price - b.price);
  }
  const expected = new Map(markets.map(({ symbol }) => [symbol, [] as string[]]));
  const started = performance.now();
  for (let i = 0; i < turns; i++) {
    const { worker, symbol, makers } = markets[i % markets.length]!;
    const head = makers.shift()!;
    expected.get(symbol)!.push(head.id);
    submit(worker, 'taker', { kind: 'place', side: 'BUY', symbol, quantity: '1', limitPrice: String(levels), tif: 'IOC' }, true);
    // Rotate the queue at the best level without changing the depth or the price distribution.
    const id = submit(worker, head.account, { kind: 'place', side: 'SELL', symbol, quantity: '1',
      limitPrice: String(head.price), tif: 'POST_ONLY' }, true);
    const nextLevel = makers.findIndex(row => row.price > head.price);
    makers.splice(nextLevel < 0 ? makers.length : nextLevel, 0, { ...head, id });
  }
  const elapsedMs = performance.now() - started;
  for (const { worker, symbol, makers } of markets) {
    assert.equal(worker.processNext(), null);
    const trades = db.all<{ maker: string }>(
      'SELECT CAST(maker_seq AS TEXT) AS maker FROM exchange_spot_trades WHERE symbol = ? ORDER BY id', symbol);
    assert.deepEqual(trades.map(row => row.maker), expected.get(symbol));
    const sizes = new Map<number, number>();
    for (const { price } of makers) sizes.set(price, (sizes.get(price) ?? 0) + 1);
    assert.deepEqual(worker.snapshot().asks, [...sizes].map(([price, size]) => ({ price: String(price), quantity: String(size) })));
  }
  assert.deepEqual(ledger.reconcile(), []);
  assert.deepEqual(checkIntegrity(db, Date.now, true).violations, []);
  samples.sort((a, b) => a - b);
  const percentile = (p: number) => Number(samples[Math.ceil(samples.length * p) - 1]!.toFixed(3));
  console.log(JSON.stringify({ node: process.version, depth, levels, turns, markets: markets.length, commands: samples.length,
    commandsPerSecond: Math.round(samples.length * 1000 / elapsedMs), p50Ms: percentile(.5), p95Ms: percentile(.95), p99Ms: percentile(.99) }));
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
